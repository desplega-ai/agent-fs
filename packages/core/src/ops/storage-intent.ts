import { createHash } from "node:crypto";
import { and, desc, eq, lte } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DB } from "../db/index.js";
import type { EmbeddingProvider } from "../search/embeddings/provider.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageAdapter } from "../storage/local-adapter.js";
import type { OpContext } from "./types.js";
import { createVersion, getS3Key } from "./versioning.js";
import { clearSearchData, indexBytesForSearch } from "./search-index.js";
import { readForSearch } from "./read-for-search.js";
import { htmlPageText } from "./mime.js";
import { withPathLock } from "./path-lock.js";
import { assertPathInsideDrive } from "./paths.js";
import { finishRemove } from "./rm.js";
import { favoritesAfterRemove } from "./favorite.js";

/**
 * Crash consistency for ops that change storage and then the database.
 *
 * A write stores the object, then records the version row and search index.
 * A crash in between leaves storage and the database disagreeing: bytes with
 * no version row, a deleted object still in search. Each such op records an
 * intent row per path before its storage call and deletes it once everything
 * is committed. A leftover row names a path to settle: reconcileStorageIntents
 * reads the object store, which is what readers see, and brings the version
 * row and search index in line with it.
 *
 * `fn` can call `settle` inside its last transaction to delete the intent rows
 * in that same commit. Otherwise they go in a commit of their own afterwards.
 */
export type IntentOp = (typeof schema.storageIntents.$inferInsert)["op"];

/** Intent ids whose op is still running in this process. */
const inflight = new Set<number>();

export async function withStorageIntent<T>(
  ctx: OpContext,
  entries: Array<{ path: string; op: IntentOp; message?: string }>,
  fn: (settle: () => Promise<void>) => Promise<T>
): Promise<T> {
  // Storage refuses such a path on every try, so its intent row could never settle.
  for (const e of entries) assertPathInsideDrive(e.path);
  const createdAt = new Date();
  const rows = await ctx.db.insert(schema.storageIntents)
    .values(entries.map((e) => ({
      orgId: ctx.orgId,
      driveId: ctx.driveId,
      path: e.path,
      op: e.op,
      author: ctx.userId,
      message: e.message ?? null,
      createdAt,
    })))
    .returning({ id: schema.storageIntents.id });
  const ids = rows.map((row) => row.id);
  for (const id of ids) inflight.add(id);
  let settled = false;
  const settle = async () => {
    await ctx.db.delete(schema.storageIntents).where(ctx.db.oneOf(schema.storageIntents.id, ids)).run();
    settled = true;
  };
  try {
    const result = await fn(settle);
    if (!settled) await settle();
    return result;
  } finally {
    // A failed op keeps its rows: the storage call may have landed anyway (a
    // timeout after the store applied it), so the sweep settles them.
    for (const id of ids) inflight.delete(id);
  }
}

/** True when an op on `path` failed or crashed midway, so storage may hold other bytes than the head version row says. */
export async function hasStorageIntent(ctx: Pick<OpContext, "db" | "driveId">, path: string): Promise<boolean> {
  const open = await ctx.db
    .select({ id: schema.storageIntents.id })
    .from(schema.storageIntents)
    .where(and(eq(schema.storageIntents.driveId, ctx.driveId), eq(schema.storageIntents.path, path)))
    .limit(1)
    .get();
  return open !== undefined;
}

/** Resolves once no op in this process is between its storage call and its commit. */
export async function drainStorageIntents(): Promise<void> {
  while (inflight.size > 0) await Bun.sleep(25);
}

export interface ReconcileDeps {
  db: DB;
  s3: StorageAdapter;
  embeddingProvider?: EmbeddingProvider | null;
}

function isNotFound(err: any): boolean {
  return (
    err?.name === "NotFound" ||
    err?.name === "NoSuchKey" ||
    err?.$metadata?.httpStatusCode === 404
  );
}

type IntentRow = typeof schema.storageIntents.$inferSelect;

/**
 * Settle one path from the object store. Idempotent: a path that already
 * agrees only gets its search index rebuilt.
 */
async function reconcileIntent(deps: ReconcileDeps, row: IntentRow): Promise<string> {
  const ctx: OpContext = {
    db: deps.db,
    s3: deps.s3,
    embeddingProvider: deps.embeddingProvider,
    orgId: row.orgId,
    driveId: row.driveId,
    userId: row.author,
  };
  const path = row.path;
  try {
    assertPathInsideDrive(path);
  } catch {
    // Recorded before withStorageIntent refused such a path: there are no stored bytes to settle.
    await ctx.db.delete(schema.storageIntents).where(eq(schema.storageIntents.id, row.id)).run();
    return "removed, storage never accepts this path";
  }
  return withPathLock(row.driveId, [path], async () => {
    let obj: Awaited<ReturnType<typeof readForSearch>> | null = null;
    try {
      obj = await readForSearch(ctx.s3, getS3Key(row.orgId, row.driveId, path), { hash: true });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    const head = await ctx.db
      .select({
        operation: schema.fileVersions.operation,
        contentHash: schema.fileVersions.contentHash,
        size: schema.fileVersions.size,
        s3VersionId: schema.fileVersions.s3VersionId,
      })
      .from(schema.fileVersions)
      .where(and(eq(schema.fileVersions.path, path), eq(schema.fileVersions.driveId, row.driveId)))
      .orderBy(desc(schema.fileVersions.version))
      .limit(1)
      .get();
    const live = head !== undefined && head.operation !== "delete";
    let outcome = "consistent";

    if (obj === null) {
      if (live) {
        await createVersion(ctx, { path, s3VersionId: "", operation: "delete", message: row.message ?? undefined });
        outcome = "recorded delete";
      }
      // Run even when the tombstone is already there: a crash between it and
      // the cleanup leaves comments and stars on a deleted path. Both are
      // idempotent.
      if (row.op === "rm") await finishRemove(ctx, path);
      // shortcut: a recovered mv source skips favoritesAfterMove, so its stars are dropped, not moved; carry the destination in the intent if that matters.
      else if (row.op === "mv") await favoritesAfterRemove(ctx, path);
      await clearSearchData(ctx, path, "all");
    } else {
      const { contentHash, contentType } = obj;
      const matches = live && (await headDescribes(ctx, row, head, obj.size, contentHash));
      const page = obj.body ? await htmlPageText(obj.body, contentType) : undefined;
      if (!matches) {
        await createVersion(ctx, {
          path,
          // The local backend's version handle is the content hash (local-adapter.ts).
          s3VersionId: obj.versionId ?? (ctx.s3 instanceof LocalStorageAdapter ? contentHash : ""),
          operation: row.op === "edit" || row.op === "append" || row.op === "revert" ? row.op : "write",
          message: row.message ?? undefined,
          size: obj.size,
          etag: obj.etag,
          contentType,
          contentHash,
        });
        outcome = "recorded write";
      }
      await indexBytesForSearch(ctx, path, obj.body, contentType, page);
    }
    await ctx.db.delete(schema.storageIntents).where(eq(schema.storageIntents.id, row.id)).run();
    return outcome;
  });
}

/**
 * True when the head version row records exactly the stored bytes. A row from
 * before content_hash existed has no hash, and its size cannot tell an
 * equal-length overwrite apart, so read the bytes its version handle points
 * at. Anything unverifiable counts as a mismatch: recording a version for
 * unchanged bytes is harmless, keeping a row that names other bytes is not.
 */
async function headDescribes(
  ctx: OpContext,
  row: IntentRow,
  head: { contentHash: string | null; size: number | null; s3VersionId: string },
  size: number,
  contentHash: string
): Promise<boolean> {
  if (head.contentHash !== null) return head.contentHash === contentHash;
  if (!head.s3VersionId || head.size !== size) return false;
  try {
    const prev = await ctx.s3.getObject(getS3Key(row.orgId, row.driveId, row.path), head.s3VersionId);
    return createHash("sha256").update(prev.body).digest("hex") === contentHash;
  } catch {
    return false;
  }
}

let sweeping: Promise<number> | null = null;

/**
 * Settle every intent row older than `olderThanMs` whose op is not running in
 * this process. A row whose storage call fails (storage still down) stays for
 * the next sweep. Returns how many rows were settled.
 */
export function reconcileStorageIntents(
  deps: ReconcileDeps,
  opts: { olderThanMs?: number; log?: (msg: string) => void } = {}
): Promise<number> {
  sweeping ??= (async () => {
    const cutoff = new Date(Date.now() - (opts.olderThanMs ?? 0));
    const rows = (await deps.db
      .select()
      .from(schema.storageIntents)
      .where(lte(schema.storageIntents.createdAt, cutoff))
      .all())
      .filter((r) => !inflight.has(r.id));
    let settled = 0;
    for (const row of rows) {
      try {
        const outcome = await reconcileIntent(deps, row);
        settled++;
        if (outcome !== "consistent") opts.log?.(`storage intent ${row.op} ${row.path}: ${outcome}`);
      } catch (err) {
        opts.log?.(`storage intent ${row.op} ${row.path}: not settled (will retry): ${err instanceof Error ? err.message : err}`);
      }
    }
    return settled;
  })().finally(() => {
    sweeping = null;
  });
  return sweeping;
}
