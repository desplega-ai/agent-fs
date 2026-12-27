/**
 * Storage contract shared by every agent-fs storage backend.
 *
 * The object store is intentionally a dumb keyed blob store: almost all
 * "filesystem" semantics (version numbering, history, dedup, optimistic
 * concurrency, FTS search, comments) live in SQLite, not here. An adapter only
 * has to move bytes by key and report a small amount of metadata.
 *
 * ## Not-found error-shape contract
 *
 * Adapters MUST surface "object not found" as an error that agent-fs ops already
 * branch on. Throw an `Error` (or provider error) whose shape matches ONE of:
 *   - `err.name === "NoSuchKey"`, or
 *   - `err.name === "NotFound"`, or
 *   - `err.$metadata?.httpStatusCode === 404`
 *
 * Ops translate these into `NotFoundError` (see `ops/cat.ts:45`, `ops/stat.ts:18`,
 * `ops/signed-url.ts:31`, and the server's `routes/files.ts:77`). Surfacing any
 * other shape for a missing object would break those ~6 branches.
 *
 * These value/result types are the canonical home; `s3/client.ts` re-exports them
 * for back-compat. The names retain their historical `S3`-prefix even though they
 * are now backend-agnostic.
 */

export interface S3Object {
  key: string;
  size: number;
  lastModified: Date;
  etag?: string;
}

export interface S3ObjectVersion {
  versionId: string;
  lastModified: Date;
  size: number;
  isLatest: boolean;
}

export interface PutObjectResult {
  etag?: string;
  versionId?: string;
}

export interface GetObjectResult {
  body: Uint8Array;
  contentType?: string;
  size?: number;
  /**
   * A ranged read only: the size of the whole object the slice was cut from,
   * taken in the same read as the bytes (S3's `Content-Range` total, the open
   * file's own size). A HEAD made before the read can name another version.
   */
  totalSize?: number;
  versionId?: string;
  etag?: string;
}

/**
 * A body up to this size is read whole, so a storage failure is still a clean
 * error and the HTTP answer keeps its `Content-Length` (Bun.serve sends any
 * stream chunked, without one).
 */
export const STREAM_ABOVE_BYTES = 1024 * 1024;

/** `GetObjectResult` whose body is a stream when it is over `STREAM_ABOVE_BYTES` or its size is unknown. */
export interface GetObjectStreamResult extends Omit<GetObjectResult, "body"> {
  body: Uint8Array | ReadableStream<Uint8Array>;
}

/** Inclusive 0-based byte range, as on the HTTP `Range` wire: `{ start: 0, end: 99 }` is the first 100 bytes. */
export interface ByteRange {
  start: number;
  end: number;
}

export interface HeadObjectResult {
  contentType?: string;
  size: number;
  lastModified?: Date;
  etag?: string;
  versionId?: string;
}

/**
 * Static feature metadata an adapter advertises so ops can gate optional
 * behavior and surface a typed `UnsupportedOperation` instead of a raw backend
 * error when a backend can't satisfy a request.
 */
export interface StorageCapabilities {
  /** Old-content retrieval by version handle — powers `revert` and historical `diff`. */
  versioning: boolean;
  /** Native presigned download URLs. Backends without this fall back to the daemon `/raw` URL. */
  presignedUrls: boolean;
  /** Presigned multipart uploads (`MultipartUploadAdapter`). Absent means unsupported. */
  presignedUploads?: boolean;
}

export interface UploadedPart {
  partNumber: number;
  size: number;
  etag: string;
}

/**
 * Optional multipart surface for large uploads. The client PUTs parts straight
 * to storage through presigned URLs; the object appears at `key` only when
 * the server completes the upload.
 */
export interface MultipartUploadAdapter {
  createMultipartUpload(key: string, contentType?: string): Promise<string>;
  getPresignedUploadPartUrl(key: string, uploadId: string, partNumber: number, expiresIn: number): Promise<string>;
  /** Every uploaded part, ordered by part number. */
  listUploadedParts(key: string, uploadId: string): Promise<UploadedPart[]>;
  completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]): Promise<PutObjectResult>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
  /** SHA-256 hex of the stored bytes, streamed so a large object never sits in memory. */
  hashObject(key: string, versionId?: string): Promise<string>;
}

export function supportsMultipartUpload(adapter: StorageAdapter): adapter is StorageAdapter & MultipartUploadAdapter {
  return adapter.capabilities.presignedUploads === true;
}

/**
 * The contract every storage backend implements. The signatures are the exact
 * 10-method surface that ops call through `OpContext.s3`, plus the mutable
 * `versioningEnabled` flag and the static `capabilities` metadata.
 */
export interface StorageAdapter {
  /** Whether object-level versioning is currently enabled on this backend. */
  versioningEnabled: boolean;
  /** Feature metadata for capability gating. */
  readonly capabilities: StorageCapabilities;

  putObject(
    key: string,
    body: string | Uint8Array,
    metadata?: Record<string, string>,
    contentType?: string,
  ): Promise<PutObjectResult>;

  /**
   * `opts.range` reads only those bytes: `body` holds the slice, never the
   * whole object. The caller keeps `range` inside the object (`end` past the
   * last byte is clamped to it). A ranged read sets `totalSize`.
   */
  getObject(
    key: string,
    versionId?: string,
    opts?: { abortSignal?: AbortSignal; range?: ByteRange },
  ): Promise<GetObjectResult>;

  /**
   * `getObject` for a body that goes straight to a client: a large one is never
   * held in memory. The caller reads the stream to its end or cancels it, which
   * ends the storage read. A stream that cannot deliver every byte errors, it
   * never just ends early. An op that reads the stream itself passes `prompt`:
   * then downloads to slow clients cannot use up its storage connections.
   * `publicLink` marks a download without a sign-in: those use up their own
   * connections, not the ones of members.
   */
  getObjectStream(key: string, range?: ByteRange, opts?: { prompt?: boolean; publicLink?: boolean }): Promise<GetObjectStreamResult>;

  deleteObject(key: string): Promise<void>;

  /** `contentType` replaces the source object's type on the destination. */
  copyObject(fromKey: string, toKey: string, contentType?: string): Promise<PutObjectResult>;

  /**
   * `maxKeys` caps the result at that many objects plus prefixes.
   * `maxDepth` lets adapters skip deeper objects. Callers must still filter the result.
   * `abortSignal` stops the listing: no further page is read, and the call rejects with its reason.
   */
  listObjects(
    prefix: string,
    options?: { delimiter?: string; maxKeys?: number; maxDepth?: number; abortSignal?: AbortSignal },
  ): Promise<{ objects: S3Object[]; prefixes: string[] }>;

  headObject(key: string): Promise<HeadObjectResult>;

  listObjectVersions(key: string): Promise<S3ObjectVersion[]>;

  checkVersioningEnabled(): Promise<boolean>;

  enableVersioning(): Promise<boolean>;

  /**
   * `signingDate` pins the moment the URL is signed at. Left out, the signer
   * reads the clock itself, later than the caller did if signing is slow; a
   * caller that must not let the URL outlive a deadline passes it, so the URL
   * dies at `signingDate + expiresIn` whatever the signing latency.
   */
  getPresignedUrl(
    key: string,
    expiresIn?: number,
    responseContentType?: string,
    responseContentDisposition?: string,
    signingDate?: Date,
  ): Promise<string>;
}
