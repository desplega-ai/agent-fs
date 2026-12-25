import { and, eq, gte, lt, sql } from "drizzle-orm";
import { schema, type DB } from "../db/index.js";
import type { OpContext } from "./types.js";
import { getS3Key } from "./versioning.js";
import { listFolderSuggestion, normalizePrefix } from "./paths.js";
import { NotFoundError, ValidationError } from "../errors.js";
import { perConnection } from "../identity/rbac.js";

/**
 * Folder checks at one time, over all calls in this process. The S3 client opens
 * at most 50 connections, and the rest stay free for other requests.
 */
const FOLDER_CHECK_CONCURRENCY = 32;
let freeChecks = FOLDER_CHECK_CONCURRENCY;
const waitingChecks: Array<() => void> = [];
/** A listing can bring 1,000 keys, and parsing them blocks the server. */
const FOLDER_LIST_CONCURRENCY = 8;
/** Folders that one query checks. SQLite runs it on the main thread. */
const FOLDER_ROW_BATCH_SIZE = 500;

/**
 * The directory prefixes (each ends in `/`) among `dirs` that hold a
 * non-deleted file. Each one is an index seek that stops at the first live row.
 */
const liveDirs = perConnection((db) => {
  const dir = sql<string>`value`;
  // Every path starting with `dir` sorts in [dir, dir with its last `/` bumped
  // to `0`), the next character, so the (drive_id, path) index answers it.
  // A scalar subquery with ORDER BY, not EXISTS: Postgres drops the order from
  // an EXISTS and may then scan the table for a folder.
  const liveRow = db
    .select({ one: sql`1` })
    .from(schema.files)
    .where(
      and(
        eq(schema.files.driveId, sql.placeholder("driveId")),
        gte(schema.files.path, dir),
        lt(schema.files.path, sql`substr(${dir}, 1, length(${dir}) - 1) || '0'`),
        eq(schema.files.isDeleted, false)
      )
    )
    .orderBy(schema.files.path)
    .limit(1);
  return db
    .select({ dir })
    .from(db.eachOf(sql.placeholder("dirs")))
    .where(sql`(${liveRow}) IS NOT NULL`)
    .prepare();
});

/**
 * What a normalized path names in storage right now: `file`, `directory`, or
 * null when nothing is there.
 *
 * A folder is an implicit prefix with no object of its own; one level of
 * listing is enough to tell it exists. The listing also runs when the object
 * exists, because S3 can hold an object and a folder under one name, and a
 * folder wins over a file.
 */
export async function resolvePathKind(
  ctx: OpContext,
  path: string
): Promise<"file" | "directory" | null> {
  let isFile = false;
  if (path !== "/") {
    try {
      await ctx.s3.headObject(getS3Key(ctx.orgId, ctx.driveId, path));
      isFile = true;
    } catch (err: any) {
      if (!(err?.name === "NotFound" || err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404)) {
        throw err;
      }
    }
  }
  const prefix = normalizePrefix(path);
  const level = await ctx.s3.listObjects(getS3Key(ctx.orgId, ctx.driveId, prefix), {
    delimiter: "/",
  });
  if (level.objects.length > 0) return "directory";
  if ((await liveFolderPrefixes(ctx, level.prefixes)).length > 0) return "directory";
  return isFile ? "file" : null;
}

/**
 * The error for a read whose object is missing in storage. A folder has no
 * object of its own, so a read of one fails the same way as a missing file;
 * only this failure path pays for the extra lookup.
 */
export async function missingFileError(
  ctx: OpContext,
  path: string
): Promise<NotFoundError | ValidationError> {
  if ((await resolvePathKind(ctx, path)) === "directory") {
    return new ValidationError(`Path is a directory: ${path}`, {
      field: "path",
      suggestion: listFolderSuggestion(path),
    });
  }
  return new NotFoundError(`File not found: ${path}`, { path });
}

/**
 * The folder prefixes (S3 CommonPrefixes of this drive) that still hold a live
 * file, in input order.
 *
 * A prefix alone does not prove a folder: a versioned bucket can keep
 * reporting a prefix whose objects are all noncurrent versions behind delete
 * markers (MinIO does). A non-deleted `files` row answers from the database;
 * only a prefix without one costs a storage read, because the bucket can hold
 * objects the database has no row for.
 */
export async function liveFolderPrefixes(
  ctx: OpContext,
  prefixes: string[],
  withoutLiveRow?: string[]
): Promise<string[]> {
  const unproven = withoutLiveRow ?? (await foldersWithoutLiveRow(ctx, prefixes));
  const found = await readFolders(unproven, (s3Prefix) => hasObject(ctx, s3Prefix), FOLDER_CHECK_CONCURRENCY);
  const empty = new Set(unproven.filter((_, i) => !found[i]));
  return prefixes.filter((s3Prefix) => !empty.has(s3Prefix));
}

/** Whether storage holds an object under the prefix. */
async function hasObject(ctx: OpContext, s3Prefix: string): Promise<boolean> {
  if (freeChecks > 0) freeChecks--;
  else await new Promise<void>((resolve) => waitingChecks.push(resolve));
  try {
    return (await ctx.s3.listObjects(s3Prefix, { maxKeys: 1, abortSignal: ctx.signal })).objects.length > 0;
  } finally {
    const next = waitingChecks.shift();
    if (next) next();
    else freeChecks++;
  }
}

/** The folder prefixes no live `files` row proves. Each one costs `liveFolderPrefixes` a storage read. */
export async function foldersWithoutLiveRow(ctx: OpContext, prefixes: string[]): Promise<string[]> {
  const driveKey = getS3Key(ctx.orgId, ctx.driveId, "/");
  const dirs = prefixes.map((s3Prefix) => "/" + s3Prefix.slice(driveKey.length));
  const live = new Set<string>();
  for (let offset = 0; offset < dirs.length; offset += FOLDER_ROW_BATCH_SIZE) {
    const batch = ctx.db.list(dirs.slice(offset, offset + FOLDER_ROW_BATCH_SIZE));
    for (const { dir } of await liveDirs(ctx.db).all({ driveId: ctx.driveId, dirs: batch })) live.add(dir);
  }
  return prefixes.filter((_, i) => !live.has(dirs[i]));
}

/** One storage read per folder, at most `concurrency` at a time. Results keep the input order. */
export async function readFolders<T>(
  prefixes: string[],
  read: (s3Prefix: string) => Promise<T>,
  concurrency = FOLDER_LIST_CONCURRENCY
): Promise<T[]> {
  const results: T[] = [];
  for (let offset = 0; offset < prefixes.length; offset += concurrency) {
    results.push(...await Promise.all(prefixes.slice(offset, offset + concurrency).map(read)));
  }
  return results;
}

/** The size in the live row of a file, or `undefined` when it has none. Storage can be ahead of it. */
export async function liveFileSize(db: DB, file: { driveId: string; path: string }): Promise<number | undefined> {
  const { files } = schema;
  const row = await db
    .select({ size: files.size })
    .from(files)
    .where(and(eq(files.path, file.path), eq(files.driveId, file.driveId), eq(files.isDeleted, false)))
    .get();
  return row?.size;
}
