import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  GetBucketVersioningCommand,
  PutBucketVersioningCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { S3StorageConfig } from "../config.js";
import type {
  StorageAdapter,
  StorageCapabilities,
  MultipartUploadAdapter,
  UploadedPart,
  S3Object,
  S3ObjectVersion,
  PutObjectResult,
  GetObjectResult,
  GetObjectStreamResult,
  HeadObjectResult,
  ByteRange,
} from "../storage/adapter.js";
import { STREAM_ABOVE_BYTES } from "../storage/adapter.js";
import { startDeadline } from "../storage/deadline.js";
import { assertKeyInsideDrive } from "../storage/key-guard.js";
import { sendListPage } from "./list-page.js";
import { StorageUnavailableError } from "../errors.js";

// These value/result types now live in storage/adapter.ts (canonical home).
// Re-exported here for back-compat with existing `s3/client.js` / `@/core` imports.
export type {
  S3Object,
  S3ObjectVersion,
  PutObjectResult,
  GetObjectResult,
  HeadObjectResult,
} from "../storage/adapter.js";

const S3_CONNECTION_TIMEOUT_MS = 5_000;
const S3_SOCKET_TIMEOUT_MS = 30_000;
const S3_MAX_ATTEMPTS = 3;
/**
 * Total time one storage call may take, retries included. Without it a
 * partition holds a request for 3 attempts x the 30 s socket timeout, longer
 * than the CLI's 60 s timeout. Bodies get 1 s more per MiB on top. Time in
 * which this server was busy does not count (storage/deadline.ts).
 */
const S3_DEADLINE_MS = 15_000;
/**
 * Temporary credentials with less than this left are renewed before they sign
 * a presigned URL that should outlive them: a URL dies with the credentials
 * that signed it, and the AWS SDK renews credentials ahead of expiry but hands
 * out the old ones until the new ones arrive. A third of the shortest STS
 * session (15 minutes), so fresh credentials are not due again at once.
 */
const PRESIGN_RENEWAL_WINDOW_S = 300;
/** How long a presign waits for that renewal before it signs with the credentials it has. */
const PRESIGN_RENEWAL_WAIT_MS = 2_000;
/**
 * No renewal is forced for this long after one that left the credentials due,
 * the AWS SDK's shortest backoff after a failed renewal. The SDK has no backoff
 * for environment and credential_process credentials, and a slow renewal would
 * otherwise hold up every presign.
 */
const PRESIGN_RENEWAL_PAUSE_MS = 60_000;

/** Network-level failures: the request never got an HTTP answer. */
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT",
  "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ConnectionRefused",
]);

/** True when an S3 error means "storage unreachable or failing", not "bad request". */
export function isStorageUnavailable(err: any): boolean {
  const status = err?.$metadata?.httpStatusCode;
  if (typeof status === "number") return status >= 500;
  return (
    NETWORK_ERROR_CODES.has(err?.code) ||
    ["TimeoutError", "RequestTimeout", "RequestTimeoutException"].includes(err?.name) ||
    /socket hang up|socket connection was closed|unable to connect/i.test(String(err?.message ?? ""))
  );
}

/**
 * The configured key pair, or `undefined` when neither key is set: the AWS SDK
 * then finds credentials through its default chain (an IAM role through EKS
 * Pod Identity, IRSA, ECS or EC2, or an SSO profile) and renews temporary ones
 * before they expire. Throws on half a pair.
 */
function s3Credentials(config: S3StorageConfig) {
  const { accessKeyId, secretAccessKey } = config;
  if (!accessKeyId && !secretAccessKey) return undefined;
  if (!accessKeyId || !secretAccessKey) {
    const [set, unset] = accessKeyId ? ["accessKeyId", "secretAccessKey"] : ["secretAccessKey", "accessKeyId"];
    throw new Error(
      `S3 ${set} is set but ${unset} is not: set both, or neither to use the AWS SDK's default credential chain`
    );
  }
  return { accessKeyId, secretAccessKey };
}

/** URL-encode each `/`-separated segment of a key, keeping the slashes. */
function encodeCopySourceKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

/** The total of a `Content-Range: bytes a-b/total` answer; `undefined` when absent or `*`. */
function contentRangeTotal(header: string | undefined): number | undefined {
  const m = header && /\/(\d+)\s*$/.exec(header);
  return m ? Number(m[1]) : undefined;
}

// Every key (or prefix) goes through assertKeyInsideDrive first: S3-compatible
// providers differ on whether they resolve `..` in a key, so a key must not carry one.
export class AgentS3Client implements StorageAdapter, MultipartUploadAdapter {
  private client: S3Client;
  private presignClient: S3Client;
  /**
   * For the large bodies of a `getObjectStream` that is not `prompt`: its socket
   * sits idle while a slow client catches up, so it has no socket timeout
   * (`paced` limits the waits on storage instead), and its own connection pool,
   * so long downloads never starve the other calls.
   */
  private streamClient: S3Client;
  /** `streamClient` for `publicLink` bodies, with a pool of its own. */
  private publicStreamClient: S3Client;
  private bucket: string;
  versioningEnabled: boolean = false;
  /** Per-call deadline; a field so tests can shorten it. */
  private deadlineMs = S3_DEADLINE_MS;
  /** Longest wait for one chunk of a streamed body; a field so tests can shorten it. */
  private chunkWaitMs = S3_SOCKET_TIMEOUT_MS;
  /** How long a presign waits for a renewal; a field so tests can shorten it. */
  private renewalWaitMs = PRESIGN_RENEWAL_WAIT_MS;
  /** The AWS SDK's credential provider, with its cache; both clients sign with it. */
  private credentialProvider: S3Client["config"]["credentials"];
  /** No renewal is forced before this time (see `presign`). */
  private renewalPausedUntil = 0;

  /** S3/MinIO supports both bucket versioning and native presigned URLs. */
  get capabilities(): StorageCapabilities {
    return { versioning: this.versioningEnabled, presignedUrls: true, presignedUploads: true };
  }

  constructor(config: S3StorageConfig) {
    this.bucket = config.bucket;
    // socketTimeout only closes an idle socket. requestTimeout measures the
    // entire request, including a streaming upload, so it would cap large uploads.
    const options = {
      region: config.region,
      endpoint: config.endpoint,
      forcePathStyle: true, // Required for MinIO and most S3-compatible providers
      maxAttempts: S3_MAX_ATTEMPTS,
      // From 2 MiB up the SDK sends `Expect: 100-continue` by default, and its
      // HTTP handler opens a new connection for each such request.
      expectContinueHeader: false,
    };
    const connectionTimeout = S3_CONNECTION_TIMEOUT_MS;
    this.client = new S3Client({
      ...options,
      credentials: s3Credentials(config),
      requestHandler: { connectionTimeout, socketTimeout: S3_SOCKET_TIMEOUT_MS },
    });
    this.credentialProvider = this.client.config.credentials;
    const streamClient = () => new S3Client({
      ...options,
      credentials: this.credentialProvider,
      requestHandler: { connectionTimeout, socketTimeout: 0 },
    });
    this.streamClient = streamClient();
    this.publicStreamClient = streamClient();
    this.presignClient = new S3Client({
      region: config.region,
      endpoint: config.publicEndpoint ?? config.endpoint,
      credentials: this.credentialProvider,
      forcePathStyle: true,
      // A presigned URL is signed before its body exists. The SDK default would sign the
      // checksum of an empty body into a part URL, and the store then refuses the part.
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    this.versioningEnabled = config.versioningEnabled ?? false;
  }

  private bodyDeadlineMs(bytes: number): number {
    return this.deadlineMs + Math.floor(bytes / (1024 * 1024)) * 1000;
  }

  /**
   * The signing credentials. Failing to get them, whatever the reason (none
   * anywhere, STS refusing the role, a missing web identity token), leaves
   * storage unavailable, and so do expired ones: after a failed renewal the
   * SDK backs off and hands out what it has, expired or not. The provider's
   * own message stays in `cause`: it can hold a credential_process command
   * line. A renewal the SDK starts itself, while retrying a request S3 refused
   * the credentials for, fails inside that request instead; the next call
   * reports it here.
   */
  private async loadCredentials(options?: { forceRefresh: boolean }) {
    const credentials = await this.credentialProvider(options).catch((err) => {
      throw new StorageUnavailableError("Storage credentials could not be loaded", { cause: err });
    });
    if (credentials.expiration && credentials.expiration.getTime() <= Date.now()) {
      throw new StorageUnavailableError(
        `The storage credentials expired at ${credentials.expiration.toISOString()} and could not be renewed`,
      );
    }
    return credentials;
  }

  /**
   * Force a renewal of the signing credentials, waiting at most `renewalWaitMs`.
   * If it fails or is slower, return a plain load instead: that is what the
   * signer will get (the SDK's cached credentials, or its error).
   */
  private async renewCredentials() {
    const late = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), this.renewalWaitMs).unref());
    const renewed = await Promise.race([this.loadCredentials({ forceRefresh: true }), late]).catch(() => undefined);
    return renewed ?? this.loadCredentials();
  }

  /**
   * Run one SDK call with the credentials it will be signed with. A call that
   * gets no credentials or fails to reach storage, or a read past its deadline,
   * throws StorageUnavailableError (HTTP 503); S3's own 4xx answers (NoSuchKey,
   * AccessDenied) pass through unchanged. `rearm` restarts the deadline, for a
   * body whose size is known only from the headers.
   *
   * Writes get no deadline here (`deadlineMs: null`): closing a socket that
   * still holds a PUT lets the kernel deliver it later, after a newer write to
   * the same key, and the stale bytes win. The op answers on time instead and
   * finishes in the background (ops/answer-within.ts).
   */
  private async call<T>(
    deadlineMs: number | null,
    fn: (signal: AbortSignal, rearm: (ms: number) => void, credentials: { expiration?: Date }) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    // An abort that already happened never fires its event, so check it before any work.
    callerSignal?.throwIfAborted();
    const ac = new AbortController();
    let expire!: (err: Error) => void;
    // Raced as well as aborted: a body stream the SDK no longer watches still fails on time.
    const expired = new Promise<never>((_, reject) => { expire = reject; });
    const deadline = deadlineMs === null ? undefined : startDeadline(deadlineMs, (ms) => {
      expire(new StorageUnavailableError(`Storage did not answer within ${Math.round(ms / 1000)} s`));
      ac.abort();
    });
    // Writes never pass a caller signal, so a caller abort cannot cancel a PUT.
    const forward = () => {
      expire(callerSignal!.reason);
      ac.abort(callerSignal!.reason);
    };
    callerSignal?.addEventListener("abort", forward, { once: true });
    const work = this.loadCredentials().then((credentials) => fn(ac.signal, (ms) => deadline?.rearm(ms), credentials));
    work.catch(() => {}); // the loser of the race below must not surface as unhandled
    try {
      return await Promise.race([work, expired]);
    } catch (err) {
      if (err instanceof StorageUnavailableError || callerSignal?.aborted) throw err;
      if (isStorageUnavailable(err)) {
        throw new StorageUnavailableError("Storage is unreachable", { cause: err });
      }
      throw err;
    } finally {
      deadline?.cancel();
      callerSignal?.removeEventListener("abort", forward);
    }
  }

  async putObject(
    key: string,
    body: string | Uint8Array,
    metadata?: Record<string, string>,
    contentType?: string,
  ): Promise<PutObjectResult> {
    assertKeyInsideDrive(key);
    const bytes = typeof body === "string" ? Buffer.from(body) : body;
    const result = await this.call(null, () =>
      this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: bytes,
          Metadata: metadata,
          ...(contentType && { ContentType: contentType }),
        })
      )
    );
    return {
      etag: result.ETag,
      versionId: result.VersionId,
    };
  }

  async getObject(
    key: string,
    versionId?: string,
    opts?: { abortSignal?: AbortSignal; range?: ByteRange }
  ): Promise<GetObjectResult> {
    assertKeyInsideDrive(key);
    return this.call(this.deadlineMs, async (abortSignal, rearm) => {
      const { body, ...info } = await this.openObject(this.client, abortSignal, key, versionId, opts?.range);
      rearm(this.bodyDeadlineMs(info.size ?? 0));
      return { ...info, body: await body.transformToByteArray() };
    }, opts?.abortSignal);
  }

  async getObjectStream(key: string, range?: ByteRange, opts?: { prompt?: boolean; publicLink?: boolean }): Promise<GetObjectStreamResult> {
    assertKeyInsideDrive(key);
    const stop = new AbortController();
    const streamClient = opts?.publicLink ? this.publicStreamClient : this.streamClient;
    return this.call(this.deadlineMs, async (deadline, rearm) => {
      const signal = AbortSignal.any([deadline, stop.signal]);
      const open = (client: S3Client) => this.openObject(client, signal, key, undefined, range);
      const isLarge = (size?: number) => size === undefined || size > STREAM_ABOVE_BYTES;
      // Paused downloads can take every connection of the stream client, so a small
      // body must not come from it, nor one of a `prompt` caller, who reads to
      // the end at once. A range tells its size up front. A whole object does
      // not: a large download is asked for a second time.
      const download = !opts?.prompt;
      const longRange = download && !!range && isLarge(range.end - range.start + 1);
      let got = await open(longRange ? streamClient : this.client);
      if (download && !longRange && isLarge(got.size)) {
        (got.body as Readable).destroy();
        got = await open(streamClient);
      }
      const { body, ...info } = got;
      const deadlineMs = this.bodyDeadlineMs(info.size ?? 0);
      if (isLarge(info.size)) {
        return { ...info, body: this.paced(body.transformToWebStream(), info.size, deadlineMs, () => stop.abort()) };
      }
      rearm(deadlineMs);
      return { ...info, body: await body.transformToByteArray() };
    });
  }

  /** The answer to one GET, its body not read yet. */
  private async openObject(client: S3Client, abortSignal: AbortSignal, key: string, versionId?: string, range?: ByteRange) {
    const result = await client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(versionId && { VersionId: versionId }),
        ...(range && { Range: `bytes=${range.start}-${range.end}` }),
      }),
      { abortSignal }
    );
    return {
      body: result.Body!,
      contentType: result.ContentType,
      size: result.ContentLength,
      ...(range && { totalSize: contentRangeTotal(result.ContentRange) }),
      versionId: result.VersionId,
      etag: result.ETag,
    };
  }

  /**
   * `source` at the pace of its reader. Only the time spent waiting on storage
   * counts against `budgetMs`, and one wait lasts at most `chunkWaitMs`: a slow
   * client is no storage failure. Any failure, a body that is not `size` bytes
   * long included, errors the stream, and `stop` ends the storage read.
   */
  private paced(source: ReadableStream<Uint8Array>, size: number | undefined, budgetMs: number, stop: () => void): ReadableStream<Uint8Array> {
    const reader = source.getReader();
    let received = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const waitMs = Math.min(budgetMs, this.chunkWaitMs);
        const started = performance.now();
        let deadline: ReturnType<typeof startDeadline> | undefined;
        try {
          const { done, value } = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              deadline = startDeadline(waitMs, () => reject(new StorageUnavailableError(`Storage stopped sending after ${received} bytes`)));
            }),
          ]);
          budgetMs -= performance.now() - started - deadline!.forgiven();
          if (!done) {
            received += value.length;
            return controller.enqueue(value);
          }
          if (size !== undefined && received !== size) {
            throw new StorageUnavailableError(`Storage sent ${received} of ${size} bytes`);
          }
          controller.close();
        } catch (err) {
          stop();
          if (err instanceof StorageUnavailableError || !isStorageUnavailable(err)) throw err;
          throw new StorageUnavailableError("Storage is unreachable", { cause: err });
        } finally {
          deadline?.cancel();
        }
      },
      cancel: stop,
    }, { highWaterMark: 0 });
  }

  async deleteObject(key: string): Promise<void> {
    assertKeyInsideDrive(key);
    await this.call(null, () =>
      this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
    );
  }

  async copyObject(fromKey: string, toKey: string, contentType?: string): Promise<PutObjectResult> {
    assertKeyInsideDrive(fromKey);
    assertKeyInsideDrive(toKey);
    const result = await this.call(null, () => this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        // The SDK encodes `Key` but sends `CopySource` as given, and the
        // provider URL-decodes it. Encode each segment so the source key is
        // read back exactly as written (a `%2e%2e` stays literal, and `%`,
        // `?`, `#` or a space in a name survive).
        CopySource: `${this.bucket}/${encodeCopySourceKey(fromKey)}`,
        Key: toKey,
        // COPY (the default) keeps the source type; REPLACE is the only way to set a new one.
        ...(contentType && { MetadataDirective: "REPLACE", ContentType: contentType }),
      })
    ));
    return {
      etag: result.CopyObjectResult?.ETag,
      versionId: result.VersionId,
    };
  }

  async listObjects(
    prefix: string,
    options?: { delimiter?: string; maxKeys?: number; abortSignal?: AbortSignal }
  ): Promise<{ objects: S3Object[]; prefixes: string[] }> {
    assertKeyInsideDrive(prefix);
    const objects: S3Object[] = [];
    const prefixes: string[] = [];
    const seenPrefixes = new Set<string>();
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;

    while (true) {
      const page = await this.call(this.deadlineMs, (abortSignal) => sendListPage(this.client, {
        Bucket: this.bucket,
        Prefix: prefix,
        ...(options?.delimiter !== undefined && { Delimiter: options.delimiter }),
        ...(options?.maxKeys !== undefined && { MaxKeys: options.maxKeys }),
        ...(continuationToken !== undefined && { ContinuationToken: continuationToken }),
      }, abortSignal), options?.abortSignal);

      objects.push(...page.objects);
      for (const commonPrefix of page.prefixes) {
        if (!seenPrefixes.has(commonPrefix)) {
          seenPrefixes.add(commonPrefix);
          prefixes.push(commonPrefix);
        }
      }

      // A capped listing is one page: S3 never returns more than MaxKeys.
      if (!page.isTruncated || options?.maxKeys !== undefined) return { objects, prefixes };

      const nextToken = page.nextToken;
      if (!nextToken) {
        throw new Error("S3 returned a truncated listing without a continuation token");
      }
      if (seenTokens.has(nextToken)) {
        throw new Error("S3 returned a repeating continuation token");
      }
      seenTokens.add(nextToken);
      continuationToken = nextToken;
    }
  }

  async headObject(key: string): Promise<HeadObjectResult> {
    assertKeyInsideDrive(key);
    const result = await this.call(this.deadlineMs, (abortSignal) =>
      this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal })
    );
    return {
      contentType: result.ContentType,
      size: result.ContentLength ?? 0,
      lastModified: result.LastModified,
      etag: result.ETag,
      versionId: result.VersionId,
    };
  }

  async listObjectVersions(key: string): Promise<S3ObjectVersion[]> {
    assertKeyInsideDrive(key);
    const result = await this.call(this.deadlineMs, (abortSignal) =>
      this.client.send(new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: key }), { abortSignal })
    );
    return (result.Versions ?? [])
      .filter((v) => v.Key === key)
      .map((v) => ({
        versionId: v.VersionId!,
        lastModified: v.LastModified ?? new Date(),
        size: v.Size ?? 0,
        isLatest: v.IsLatest ?? false,
      }));
  }

  async checkVersioningEnabled(): Promise<boolean> {
    try {
      const result = await this.call(this.deadlineMs, (abortSignal) =>
        this.client.send(new GetBucketVersioningCommand({ Bucket: this.bucket }), { abortSignal })
      );
      return result.Status === "Enabled";
    } catch {
      return false;
    }
  }

  async enableVersioning(): Promise<boolean> {
    try {
      await this.call(this.deadlineMs, (abortSignal) =>
        this.client.send(
          new PutBucketVersioningCommand({
            Bucket: this.bucket,
            VersioningConfiguration: { Status: "Enabled" },
          }),
          { abortSignal }
        )
      );
      this.versioningEnabled = true;
      return true;
    } catch {
      return false;
    }
  }

  async getPresignedUrl(
    key: string,
    expiresIn: number = 86400,
    responseContentType?: string,
    responseContentDisposition?: string,
    signingDate?: Date,
  ): Promise<string> {
    assertKeyInsideDrive(key);
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ...(responseContentType && { ResponseContentType: responseContentType }),
      ...(responseContentDisposition && { ResponseContentDisposition: responseContentDisposition }),
    });
    return this.presign(command, expiresIn, signingDate);
  }

  /**
   * Sign `command` for `expiresIn` seconds, or until the signing credentials
   * expire if that is sooner: S3 refuses a presigned URL once the temporary
   * credentials that signed it have expired, whatever its X-Amz-Expires says.
   * A fixed key pair has no expiry and keeps the asked lifetime. Callers report
   * the lifetime the URL got (ops/share.ts, `presignedUrlLifetime`).
   */
  private presign(command: GetObjectCommand | UploadPartCommand, expiresIn: number, signingDate = new Date()): Promise<string> {
    const secondsLeft = (expiration: Date) => Math.floor((expiration.getTime() - signingDate.getTime()) / 1000);
    const renewBelow = Math.min(expiresIn, PRESIGN_RENEWAL_WINDOW_S);
    const dueForRenewal = (expiration?: Date) => !!expiration && secondsLeft(expiration) < renewBelow;
    return this.call(this.deadlineMs, async (_signal, _rearm, { expiration }) => {
      if (dueForRenewal(expiration) && Date.now() >= this.renewalPausedUntil) {
        ({ expiration } = await this.renewCredentials());
        if (dueForRenewal(expiration)) this.renewalPausedUntil = Date.now() + PRESIGN_RENEWAL_PAUSE_MS;
      }
      if (expiration) {
        const left = secondsLeft(expiration);
        if (left < 1) {
          throw new StorageUnavailableError(
            `The storage credentials expire at ${expiration.toISOString()}; no presigned URL can be signed with them`,
          );
        }
        expiresIn = Math.min(expiresIn, left);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- AWS SDK type mismatch between client-s3 and s3-request-presigner, which also infers nothing from a union of commands
      return getSignedUrl(this.presignClient as any, command as any, { expiresIn, signingDate });
    });
  }

  async createMultipartUpload(key: string, contentType?: string): Promise<string> {
    assertKeyInsideDrive(key);
    const result = await this.call(this.deadlineMs, (abortSignal) => this.client.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ...(contentType && { ContentType: contentType }) }),
      { abortSignal }
    ));
    if (!result.UploadId) throw new Error("Storage returned no multipart upload id");
    return result.UploadId;
  }

  async getPresignedUploadPartUrl(key: string, uploadId: string, partNumber: number, expiresIn: number): Promise<string> {
    assertKeyInsideDrive(key);
    const command = new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber });
    return this.presign(command, expiresIn);
  }

  async listUploadedParts(key: string, uploadId: string): Promise<UploadedPart[]> {
    assertKeyInsideDrive(key);
    const parts: UploadedPart[] = [];
    let marker: string | undefined;
    while (true) {
      const result = await this.call(this.deadlineMs, (abortSignal) => this.client.send(
        new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, ...(marker && { PartNumberMarker: marker }) }),
        { abortSignal }
      ));
      for (const p of result.Parts ?? []) {
        parts.push({ partNumber: p.PartNumber!, size: p.Size ?? 0, etag: p.ETag! });
      }
      if (!result.IsTruncated || !result.NextPartNumberMarker || result.NextPartNumberMarker === marker) break;
      marker = result.NextPartNumberMarker;
    }
    return parts.sort((a, b) => a.partNumber - b.partNumber);
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]): Promise<PutObjectResult> {
    assertKeyInsideDrive(key);
    // No deadline, like putObject: a cut-off complete can still land later.
    const result = await this.call(null, () => this.client.send(new CompleteMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
    })));
    return { etag: result.ETag, versionId: result.VersionId };
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    assertKeyInsideDrive(key);
    await this.call(this.deadlineMs, (abortSignal) => this.client.send(
      new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }),
      { abortSignal }
    ));
  }

  async hashObject(key: string, versionId?: string): Promise<string> {
    assertKeyInsideDrive(key);
    return this.call(this.deadlineMs, async (abortSignal, rearm) => {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(versionId && { VersionId: versionId }) }),
        { abortSignal }
      );
      rearm(this.bodyDeadlineMs(result.ContentLength ?? 0));
      const hash = createHash("sha256");
      for await (const chunk of result.Body!.transformToWebStream() as unknown as AsyncIterable<Uint8Array>) {
        hash.update(chunk);
      }
      return hash.digest("hex");
    });
  }
}
