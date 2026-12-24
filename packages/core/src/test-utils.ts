import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sql } from "drizzle-orm";
import type { SqlParam } from "@/storage";
import { openSqliteDatabase, type SqliteDatabase } from "@/storage-sqlite";
import { createUser, resolveUserByEmail } from "./identity/users.js";
import { listUserOrgs } from "./identity/orgs.js";
import { listDrives } from "./identity/drives.js";
import { acceptInvite, getInviteByToken } from "./identity/invites.js";
import type { DB } from "./db/index.js";
import type { OpContext } from "./ops/types.js";
import type {
  StorageAdapter,
  StorageCapabilities,
  MultipartUploadAdapter,
  UploadedPart,
  PutObjectResult,
  GetObjectResult,
  GetObjectStreamResult,
  HeadObjectResult,
  ByteRange,
  S3Object,
  S3ObjectVersion,
} from "./storage/adapter.js";

// Check if MinIO is available at localhost:9000
export async function isMinioAvailable(): Promise<boolean> {
  try {
    const res = await fetch("http://localhost:9000/minio/health/live");
    return res.ok;
  } catch {
    return false;
  }
}

// scripts/test-postgres.ts runs the tests that work on both engines a second time.
const postgresUrl = process.env.AGENT_FS_TEST_POSTGRES_URL;
export const onPostgres = !!postgresUrl;
const createPostgresDb = postgresUrl && (await import("./test-postgres.js")).postgresTestDatabases(postgresUrl);

/**
 * Create an empty database with full schema for testing: SQLite, in memory
 * unless `path` names a file, or Postgres with AGENT_FS_TEST_POSTGRES_URL set. The type is SQLite's, for the
 * tests that need its `$client` and never run on Postgres.
 */
export function createTestDb(path = ":memory:"): SqliteDatabase {
  return createPostgresDb ? (createPostgresDb() as unknown as SqliteDatabase) : openSqliteDatabase(path);
}

/** Runs SQL text with `?` placeholders on the engine under test. */
export function rawDb(db: DB) {
  const prepare = (text: string) => {
    const parts = text.split("?").map((part) => sql.raw(part));
    const bind = (params: unknown[]) => sql.join(parts.flatMap((part, i) => (i === 0 ? [part] : [sql`${params[i - 1]}`, part])));
    return {
      get: async (...params: unknown[]): Promise<unknown> => (await db.get(bind(params))) ?? null,
      all: async (...params: unknown[]): Promise<unknown[]> => db.all(bind(params)),
      run: async (...params: unknown[]): Promise<void> => void (await db.run(bind(params))),
    };
  };
  return { prepare, query: prepare, exec: (text: string) => prepare(text).run() };
}

/** The stored vectors, in no particular order. */
export async function storedVectors(db: DB): Promise<number[][]> {
  const rows = (await rawDb(db).query("SELECT embedding FROM chunk_vectors").all()) as { embedding: string | Uint8Array }[];
  return rows.map(({ embedding }) =>
    typeof embedding === "string" ? JSON.parse(embedding) : Array.from(new Float32Array(embedding.slice().buffer))
  );
}

/** Every statement `db` runs from now on. */
export function recordQueries(db: DB): { sql: string; params: SqlParam[] }[] {
  const queries: { sql: string; params: SqlParam[] }[] = [];
  const execute = db.client.execute.bind(db.client);
  db.client.execute = (sql, params, mode) => {
    queries.push({ sql, params: [...params] });
    return execute(sql, params, mode);
  };
  return queries;
}

/** A SigV4 X-Amz-Date value, so callers can read a mock URL's deadline as they would a real one. */
function amzDate(at: Date): string {
  return at.toISOString().replace(/[-:]|\.\d{3}/g, "");
}

/**
 * In-memory mock of AgentS3Client for testing without MinIO.
 */
export class MockS3Client implements StorageAdapter, MultipartUploadAdapter {
  /** In-flight multipart uploads: uploadId -> key, type and parts. */
  private uploads = new Map<string, { key: string; contentType?: string; parts: Map<number, Uint8Array> }>();

  private store = new Map<string, {
    body: Uint8Array;
    metadata?: Record<string, string>;
    contentType?: string;
    versions: Array<{
      versionId: string;
      body: Uint8Array;
      contentType?: string;
      timestamp: Date;
    }>;
  }>();
  versioningEnabled: boolean;
  private capabilityOverride?: Partial<StorageCapabilities>;

  constructor(opts?: {
    versioningEnabled?: boolean;
    /**
     * Force specific capabilities for capability-gating tests (e.g.
     * `{ versioning: false }` to model a backend that can't `revert`). The
     * override is merged over the defaults derived from `versioningEnabled`.
     */
    capabilities?: Partial<StorageCapabilities>;
  }) {
    this.versioningEnabled = opts?.versioningEnabled ?? false;
    this.capabilityOverride = opts?.capabilities;
  }

  /**
   * Mirrors AgentS3Client: versioning tracks the flag, presigned URLs are
   * faked. Any constructor `capabilities` override wins so tests can model a
   * limited backend.
   */
  get capabilities(): StorageCapabilities {
    return {
      versioning: this.versioningEnabled,
      presignedUrls: true,
      presignedUploads: true,
      ...this.capabilityOverride,
    };
  }

  async putObject(
    key: string,
    body: string | Uint8Array,
    metadata?: Record<string, string>,
    contentType?: string
  ): Promise<PutObjectResult> {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    const versionId = this.versioningEnabled ? crypto.randomUUID() : undefined;

    const existing = this.store.get(key);
    const versions = existing?.versions ?? [];
    if (versionId) {
      versions.push({ versionId, body: bytes, contentType, timestamp: new Date() });
    }

    this.store.set(key, { body: bytes, metadata, contentType, versions });
    return { etag: `"${crypto.randomUUID()}"`, versionId };
  }

  async getObject(
    key: string,
    versionId?: string,
    opts?: { range?: ByteRange },
  ): Promise<GetObjectResult> {
    const entry = this.store.get(key);
    if (!entry) {
      const err = new Error(`NoSuchKey: ${key}`);
      err.name = "NoSuchKey";
      throw err;
    }

    let body = entry.body;
    let contentType = entry.contentType;
    let resolvedVersionId = versionId;

    if (versionId && entry.versions.length > 0) {
      const version = entry.versions.find((v) => v.versionId === versionId);
      if (!version) throw new Error(`NoSuchVersion: ${versionId}`);
      body = version.body;
      contentType = version.contentType;
    } else if (entry.versions.length > 0) {
      resolvedVersionId = entry.versions[entry.versions.length - 1].versionId;
    }
    const totalSize = body.length;
    if (opts?.range) body = body.subarray(opts.range.start, opts.range.end + 1);

    return {
      body,
      contentType: contentType ?? "application/octet-stream",
      size: body.length,
      ...(opts?.range && { totalSize }),
      versionId: resolvedVersionId,
      etag: `"mock-etag"`,
    };
  }

  /** Through `getObject`, so a test that replaces that one also covers streamed reads. */
  async getObjectStream(key: string, range?: ByteRange): Promise<GetObjectStreamResult> {
    return this.getObject(key, undefined, { range });
  }

  async deleteObject(key: string): Promise<void> {
    this.store.delete(key);
  }

  async copyObject(fromKey: string, toKey: string, contentType?: string): Promise<PutObjectResult> {
    const entry = this.store.get(fromKey);
    if (!entry) {
      const err = new Error(`NoSuchKey: ${fromKey}`);
      err.name = "NoSuchKey";
      throw err;
    }
    return this.putObject(toKey, entry.body, entry.metadata, contentType ?? entry.contentType);
  }

  async listObjects(
    prefix: string,
    options?: { delimiter?: string; maxKeys?: number }
  ): Promise<{ objects: S3Object[]; prefixes: string[] }> {
    const objects: S3Object[] = [];
    const prefixSet = new Set<string>();

    for (const [key, entry] of this.store) {
      if (!key.startsWith(prefix)) continue;

      if (options?.delimiter) {
        const rest = key.slice(prefix.length);
        const delimIdx = rest.indexOf(options.delimiter);
        if (delimIdx >= 0) {
          prefixSet.add(prefix + rest.slice(0, delimIdx + 1));
          continue;
        }
      }

      objects.push({
        key,
        size: entry.body.length,
        lastModified: new Date(),
        etag: `"mock-etag"`,
      });
    }

    const max = options?.maxKeys;
    if (max === undefined) return { objects, prefixes: Array.from(prefixSet) };
    const capped = objects.slice(0, max);
    return { objects: capped, prefixes: Array.from(prefixSet).slice(0, max - capped.length) };
  }

  async headObject(key: string): Promise<HeadObjectResult> {
    const entry = this.store.get(key);
    if (!entry) {
      const err = new Error(`Not found: ${key}`);
      err.name = "NotFound";
      throw err;
    }
    return {
      contentType: entry.contentType ?? "application/octet-stream",
      size: entry.body.length,
      lastModified: new Date(),
      etag: `"mock-etag"`,
    };
  }

  async listObjectVersions(key: string): Promise<S3ObjectVersion[]> {
    const entry = this.store.get(key);
    if (!entry) return [];
    return entry.versions.map((v, i) => ({
      versionId: v.versionId,
      lastModified: v.timestamp,
      size: v.body.length,
      isLatest: i === entry.versions.length - 1,
    }));
  }

  async checkVersioningEnabled(): Promise<boolean> {
    return this.versioningEnabled;
  }

  async enableVersioning(): Promise<boolean> {
    this.versioningEnabled = true;
    return true;
  }

  async getPresignedUrl(
    key: string,
    expiresIn: number = 86400,
    responseContentType?: string,
    responseContentDisposition?: string,
    signingDate: Date = new Date(),
  ): Promise<string> {
    // Shaped like a SigV4 query so callers can read the deadline off the URL.
    const ct = responseContentType
      ? `&ct=${encodeURIComponent(responseContentType)}`
      : "";
    const cd = responseContentDisposition
      ? `&cd=${encodeURIComponent(responseContentDisposition)}`
      : "";
    return `https://mock.local/${key}?e=${expiresIn}&X-Amz-Date=${amzDate(signingDate)}&X-Amz-Expires=${expiresIn}${ct}${cd}`;
  }

  async createMultipartUpload(key: string, contentType?: string): Promise<string> {
    const uploadId = crypto.randomUUID();
    this.uploads.set(uploadId, { key, contentType, parts: new Map() });
    return uploadId;
  }

  async getPresignedUploadPartUrl(key: string, uploadId: string, partNumber: number, expiresIn: number): Promise<string> {
    return `https://mock.local/${key}?uploadId=${uploadId}&partNumber=${partNumber}&X-Amz-Date=${amzDate(new Date())}&X-Amz-Expires=${expiresIn}`;
  }

  private upload(key: string, uploadId: string) {
    const upload = this.uploads.get(uploadId);
    if (!upload || upload.key !== key) {
      const err = new Error(`NoSuchUpload: ${uploadId}`);
      err.name = "NoSuchUpload";
      throw err;
    }
    return upload;
  }

  /** Test stand-in for the client's PUT to a presigned part URL. */
  uploadPart(key: string, uploadId: string, partNumber: number, bytes: Uint8Array | string): void {
    this.upload(key, uploadId).parts.set(partNumber, typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes);
  }

  async listUploadedParts(key: string, uploadId: string): Promise<UploadedPart[]> {
    return [...this.upload(key, uploadId).parts]
      .sort(([a], [b]) => a - b)
      .map(([partNumber, body]) => ({ partNumber, size: body.length, etag: `"part-${partNumber}"` }));
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]): Promise<PutObjectResult> {
    const upload = this.upload(key, uploadId);
    const body = Buffer.concat(parts.map((p) => upload.parts.get(p.partNumber)!));
    this.uploads.delete(uploadId);
    return this.putObject(key, new Uint8Array(body), undefined, upload.contentType);
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    this.upload(key, uploadId);
    this.uploads.delete(uploadId);
  }

  async hashObject(key: string, versionId?: string): Promise<string> {
    const { body } = await this.getObject(key, versionId);
    return new Bun.CryptoHasher("sha256").update(body).digest("hex");
  }

  /** Reset all stored objects */
  clear(): void {
    this.store.clear();
  }
}

/**
 * Create a full test context with DB, mock S3, and a pre-created user/org/drive.
 */
export async function createTestContext(opts?: {
  versioningEnabled?: boolean;
  /** Force adapter capabilities (e.g. `{ versioning: false }`) for gating tests. */
  capabilities?: Partial<StorageCapabilities>;
}): Promise<{
  ctx: OpContext;
  db: SqliteDatabase;
  s3: MockS3Client;
  userId: string;
  orgId: string;
  driveId: string;
  apiKey: string;
}> {
  const db = createTestDb();
  const s3 = new MockS3Client({
    versioningEnabled: opts?.versioningEnabled ?? false,
    capabilities: opts?.capabilities,
  });

  const { user, apiKey } = await createUser(db, { email: "test@example.com" });
  const orgs = await listUserOrgs(db, user.id);
  const drives = await listDrives(db, orgs[0].id);

  const ctx: OpContext = {
    db,
    s3,
    orgId: orgs[0].id,
    driveId: drives[0].id,
    userId: user.id,
    embeddingProvider: null,
  };

  return {
    ctx,
    db,
    s3,
    userId: user.id,
    orgId: orgs[0].id,
    driveId: drives[0].id,
    apiKey,
  };
}

/**
 * Create a unique temp directory and set AGENT_FS_HOME to it.
 * Returns the dir path and a cleanup function that restores the env var and removes the temp dir.
 */
export function createTestConfigDir(): { dir: string; cleanup: () => void } {
  const originalHome = process.env.AGENT_FS_HOME;
  const dir = join(
    tmpdir(),
    `agent-fs-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  mkdirSync(dir, { recursive: true });
  process.env.AGENT_FS_HOME = dir;

  const cleanup = () => {
    if (originalHome !== undefined) {
      process.env.AGENT_FS_HOME = originalHome;
    } else {
      delete process.env.AGENT_FS_HOME;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  };

  return { dir, cleanup };
}

/**
 * Accept a pending invite as the account its email resolves to, as the
 * invitee would with their own key. For tests whose subject is not the invite
 * flow itself but that need the invitee in the org.
 */
export async function acceptInviteAsInvitee(db: DB, token: string) {
  const invite = await getInviteByToken(db, token);
  if (!invite) throw new Error("acceptInviteAsInvitee: no open invite for this token");
  const lookup = await resolveUserByEmail(db, invite.email);
  if (lookup.kind !== "found") throw new Error(`acceptInviteAsInvitee: no single account for ${invite.email}`);
  return acceptInvite(db, { token, userId: lookup.user.id });
}
