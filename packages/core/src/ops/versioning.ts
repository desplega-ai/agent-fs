import { eq, and, sql, desc, notInArray } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext } from "./types.js";
import { stripLeadingSlash } from "./paths.js";
import { AgentFSError, EditConflictError } from "../errors.js";
import { getMaxDriveBytes } from "../config.js";
import { invalidateDriveGlobListings } from "./glob-cache.js";
import { publishDriveEvent } from "../events/bus.js";
import { enqueueFileWebhooks, notifyWebhooksEnqueued } from "../webhooks/outbox.js";

/**
 * Compute the S3 object key for a file.
 * Format: <orgId>/drives/<driveId>/<path>
 */
export function getS3Key(orgId: string, driveId: string, path: string): string {
  const normalized = stripLeadingSlash(path);
  return `${orgId}/drives/${driveId}/${normalized}`;
}

/**
 * Get the next version number for a file (monotonically increasing).
 */
export async function getNextVersion(
  ctx: OpContext,
  path: string
): Promise<number> {
  const result = ctx.db
    .select({ maxVersion: sql<number>`MAX(version)` })
    .from(schema.fileVersions)
    .where(
      and(
        eq(schema.fileVersions.path, path),
        eq(schema.fileVersions.driveId, ctx.driveId)
      )
    )
    .get();

  return (result?.maxVersion ?? 0) + 1;
}

/**
 * Look up the head version row for a (path, drive) pair. Returns the
 * version number, content hash, etag, and createdAt — the exact fields
 * the `GET /raw` HTTP handler needs to emit ETag/Last-Modified/version
 * headers without forcing the route to import drizzle directly.
 *
 * Returns `null` if no versions exist yet for that file.
 */
export interface HeadVersionRow {
  version: number;
  contentHash: string | null;
  etag: string | null;
  createdAt: Date;
}

export function getHeadVersionRow(
  ctx: Pick<OpContext, "db" | "driveId">,
  path: string
): HeadVersionRow | null {
  const row = ctx.db
    .select({
      version: schema.fileVersions.version,
      contentHash: schema.fileVersions.contentHash,
      etag: schema.fileVersions.etag,
      createdAt: schema.fileVersions.createdAt,
    })
    .from(schema.fileVersions)
    .where(
      and(
        eq(schema.fileVersions.path, path),
        eq(schema.fileVersions.driveId, ctx.driveId)
      )
    )
    .orderBy(desc(schema.fileVersions.version))
    .limit(1)
    .get();

  if (!row) return null;
  return {
    version: row.version,
    contentHash: row.contentHash ?? null,
    etag: row.etag ?? null,
    createdAt: row.createdAt,
  };
}

/**
 * Pre-flight optimistic-concurrency check, shared across mutating ops.
 *
 * Returns the current head version (next - 1). If `expectedVersion` is
 * passed and doesn't match the current head, throws `EditConflictError`.
 *
 * `expectedVersion: 0` means "the file must not exist": no versions yet,
 * or the head is a delete tombstone (after `rm` or `mv`). A deleted path
 * also still matches its tombstone's version, so history-aware callers
 * keep working.
 */
export async function assertExpectedVersion(
  ctx: OpContext,
  path: string,
  expectedVersion: number | undefined
): Promise<number> {
  const head = ctx.db
    .select({
      version: schema.fileVersions.version,
      operation: schema.fileVersions.operation,
    })
    .from(schema.fileVersions)
    .where(
      and(
        eq(schema.fileVersions.path, path),
        eq(schema.fileVersions.driveId, ctx.driveId)
      )
    )
    .orderBy(desc(schema.fileVersions.version))
    .limit(1)
    .get();
  const currentVersion = head?.version ?? 0;
  const matches =
    expectedVersion === currentVersion ||
    (expectedVersion === 0 && head?.operation === "delete");
  if (expectedVersion !== undefined && !matches) {
    throw new EditConflictError(
      `Expected version ${expectedVersion} but file is at version ${currentVersion}`,
      {
        path,
        suggestion: "Re-read the file to get the current version and retry",
      }
    );
  }
  return currentVersion;
}

/**
 * Return the `content_hash` of the current head version for a file, or
 * null if the file has no versions or the head row was written before
 * the column existed.
 *
 * Used by `write` (and any future op) to short-circuit identical-content
 * writes — no S3 PUT, no version row, no FTS5/embedding work.
 */
export async function getHeadContentHash(
  ctx: OpContext,
  path: string
): Promise<string | null> {
  const result = ctx.db
    .select({ contentHash: schema.fileVersions.contentHash })
    .from(schema.fileVersions)
    .where(
      and(
        eq(schema.fileVersions.path, path),
        eq(schema.fileVersions.driveId, ctx.driveId)
      )
    )
    .orderBy(desc(schema.fileVersions.version))
    .limit(1)
    .get();

  return result?.contentHash ?? null;
}

/**
 * Reject a write that would push the drive past AGENT_FS_MAX_DRIVE_BYTES.
 * A versioning backend keeps every version, so all version sizes count;
 * otherwise only live files count, minus the paths this write replaces.
 */
export function assertDriveBudget(ctx: OpContext, addedBytes: number, replacedPaths: string[]): void {
  const max = getMaxDriveBytes();
  if (max === undefined) return;
  // shortcut: sums rows on every write (no drive_id index on file_versions); add a running counter if this shows up in profiles.
  const row = ctx.s3.capabilities.versioning
    ? ctx.db
        .select({ n: sql<number>`COALESCE(SUM(${schema.fileVersions.size}), 0)` })
        .from(schema.fileVersions)
        .where(eq(schema.fileVersions.driveId, ctx.driveId))
        .get()
    : ctx.db
        .select({ n: sql<number>`COALESCE(SUM(${schema.files.size}), 0)` })
        .from(schema.files)
        .where(and(
          eq(schema.files.driveId, ctx.driveId),
          eq(schema.files.isDeleted, false),
          notInArray(schema.files.path, replacedPaths),
        ))
        .get();
  const used = row?.n ?? 0;
  if (used + addedBytes > max) {
    throw new AgentFSError(
      "QUOTA_EXCEEDED",
      `Drive storage limit reached: ${used} of ${max} bytes used, this write needs ${addedBytes} more`,
      "Ask the server operator to raise the drive storage limit",
    );
  }
}

/**
 * Create a version record and update file metadata.
 *
 * The version-row insert + files-row upsert run inside a single SQLite
 * transaction so the unique-index conflict (path, drive_id, version)
 * becomes a single atomic failure surface — closing the TOCTOU window
 * left open by the two separate `getNextVersion()` calls in callers
 * like `write.ts`.
 *
 * The same transaction enqueues the `file.changed` webhook deliveries, so
 * they commit or roll back with the version row. So does the work of the
 * optional `inSameCommit`, which must be synchronous. Every commit is an fsync
 * that stops the event loop, so an op puts its other rows there.
 *
 * A `SQLITE_CONSTRAINT_UNIQUE` violation on `file_versions` is mapped
 * to `EditConflictError` so concurrent writers see the same conflict
 * shape that the app-layer `expectedVersion` check produces.
 */
export async function createVersion(
  ctx: OpContext,
  params: {
    path: string;
    s3VersionId: string;
    operation: "write" | "edit" | "append" | "delete" | "revert";
    message?: string;
    diffSummary?: string;
    size?: number;
    etag?: string;
    contentType?: string;
    contentHash?: string;
  },
  inSameCommit?: () => void
): Promise<number> {
  // Invalidate after storage writes but before recording the version, so failed
  // SQLite writes cannot leave a stale listing cached.
  invalidateDriveGlobListings(ctx.orgId, ctx.driveId);

  const version = await getNextVersion(ctx, params.path);
  const now = new Date();

  // Wrap the version insert + files upsert in a single SQLite transaction.
  // drizzle's bun-sqlite `transaction` is sync — all queries inside are sync too.
  let queued = 0;
  try {
    queued = ctx.db.transaction((tx) => {
      // Insert version record
      tx.insert(schema.fileVersions)
        .values({
          path: params.path,
          driveId: ctx.driveId,
          version,
          s3VersionId: params.s3VersionId,
          author: ctx.userId,
          operation: params.operation,
          message: params.message ?? null,
          diffSummary: params.diffSummary ?? null,
          size: params.size ?? null,
          etag: params.etag ?? null,
          contentHash: params.contentHash ?? null,
          createdAt: now,
        })
        .run();

      // Upsert file metadata
      const existing = tx
        .select()
        .from(schema.files)
        .where(
          and(
            eq(schema.files.path, params.path),
            eq(schema.files.driveId, ctx.driveId)
          )
        )
        .get();

      if (existing) {
        tx.update(schema.files)
          .set({
            size: params.size ?? existing.size,
            contentType: params.contentType ?? existing.contentType,
            author: ctx.userId,
            currentVersionId: String(version),
            modifiedAt: now,
            isDeleted: params.operation === "delete",
          })
          .where(
            and(
              eq(schema.files.path, params.path),
              eq(schema.files.driveId, ctx.driveId)
            )
          )
          .run();
      } else {
        tx.insert(schema.files)
          .values({
            path: params.path,
            driveId: ctx.driveId,
            size: params.size ?? 0,
            contentType: params.contentType ?? null,
            author: ctx.userId,
            currentVersionId: String(version),
            createdAt: now,
            modifiedAt: now,
            isDeleted: params.operation === "delete",
          })
          .run();
      }

      inSameCommit?.();

      return enqueueFileWebhooks(
        { ...ctx, db: tx as unknown as typeof ctx.db },
        {
          path: params.path,
          version,
          operation: params.operation,
          size: params.size ?? null,
          etag: params.etag ?? null,
          at: now,
        }
      );
    });
  } catch (err: any) {
    // Map SQLite UNIQUE(path, drive_id, version) failures from concurrent
    // writers to EditConflictError. Both bun:sqlite (SQLiteError) and the
    // underlying libsqlite surface the constraint name in the message.
    const msg = String(err?.message ?? "");
    if (
      msg.includes("UNIQUE constraint failed") &&
      msg.includes("file_versions")
    ) {
      throw new EditConflictError(
        `Concurrent write detected for ${params.path}: version ${version} already exists`,
        {
          path: params.path,
          suggestion:
            "Re-read the file to get the current version and retry the write",
        }
      );
    }
    throw err;
  }

  publishDriveEvent({
    type: "file.changed",
    driveId: ctx.driveId,
    path: params.path,
    version,
    operation: params.operation,
    actor: ctx.userId,
    at: now.toISOString(),
  });
  if (queued > 0) notifyWebhooksEnqueued();

  return version;
}
