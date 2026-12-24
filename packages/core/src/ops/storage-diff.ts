import type { S3Object } from "../storage/adapter.js";
import type { OpContext } from "./types.js";
import { getS3Key } from "./versioning.js";
import { readFolders } from "./path-kind.js";
import { foldersWithObjects, hasRow, rowsBelow, rowsIn, type LiveFile } from "./live-files.js";

/**
 * Where storage and SQLite disagree, per drive, as the last comparison of each
 * folder found it. A listing reads SQLite and applies this, so an object that
 * reached storage without agent-fs still shows, and a file whose object is gone
 * does not. Only files are kept, by path: a folder shows while a file in it
 * does. `null` means a live row without an object. A path that ends in `/` is
 * the marker object of an empty folder. In memory only: nothing here changes a
 * file, its history or search.
 *
 * shortcut: every object without a row stays in memory, and each listing reads
 * the whole map of its drive; index it by folder if a drive holds many of them.
 */
const diffs = new Map<string, Map<string, LiveFile | null>>();

/** A folder is compared again when a listing finds its last comparison older than this. */
const MAX_AGE_MS = 60_000;
const MAX_RUNNING = 4;
/** So one busy drive cannot hold up the comparisons of the others. */
const MAX_RUNNING_PER_DRIVE = 2;

interface Job {
  driveId: string;
  /** Paths that got a new version while the comparison ran. SQLite is right about those. */
  changed: Set<string>;
  run: (changed: Set<string>) => Promise<void>;
}

/** When each folder was last compared, oldest first. */
const comparedAt = new Map<string, number>();
const waiting = new Map<string, Job>();
const running = new Map<string, Job>();

const keyOf = (driveId: string, prefix: string, recursive: boolean) => `${driveId}\0${prefix}${recursive ? "**" : ""}`;

/** The differences below the directory prefix `prefix`. */
export function storageDiff(ctx: OpContext, prefix: string): Array<[string, LiveFile | null]> {
  return Array.from(diffs.get(ctx.driveId) ?? []).filter(([path]) => path.startsWith(prefix) && path !== prefix);
}

/** agent-fs recorded a version, so SQLite is right about this path again. */
export function forgetStorageDiff(driveId: string, path: string, deleted: boolean): void {
  diffs.get(driveId)?.delete(path);
  for (const job of running.values()) if (job.driveId === driveId) job.changed.add(path);
  // The folders above may now hold only objects without a row: compare them at the next listing.
  for (let cut = path.lastIndexOf("/"); deleted && cut >= 0; cut = path.lastIndexOf("/", cut - 1)) {
    for (const recursive of [true, false]) comparedAt.delete(keyOf(driveId, path.slice(0, cut + 1), recursive));
    if (cut === 0) break;
  }
}

/**
 * Compare a folder with storage after its listing was answered, for the next
 * listing. Costs the storage requests the listing itself used to wait for, at
 * most once per folder in MAX_AGE_MS. A drive that nobody lists costs none.
 */
export function compareLater(ctx: OpContext, prefix: string, recursive: boolean): void {
  const { driveId } = ctx;
  const key = keyOf(driveId, prefix, recursive);
  const fresh = (k: string) => Date.now() - (comparedAt.get(k) ?? 0) < MAX_AGE_MS;
  if (fresh(key) || fresh(keyOf(driveId, prefix, true)) || waiting.has(key) || running.has(key)) return;
  waiting.set(key, {
    driveId,
    changed: new Set(),
    run: async (changed) => {
      try {
        await compare(ctx, prefix, recursive, changed);
        // A change during the comparison can hide what else its folder holds, so compare again next time.
        if (Array.from(changed).some((path) => path.startsWith(prefix))) return;
        comparedAt.delete(key);
        comparedAt.set(key, Date.now());
        if (comparedAt.size > 10_000) comparedAt.delete(comparedAt.keys().next().value!);
      } catch (err) {
        console.error(`storage compare: ${prefix}: ${err instanceof Error ? err.message : err}`);
      }
    },
  });
  // After the current turn, so the comparison never delays the answer.
  setImmediate(startNext);
}

function startNext(): void {
  for (const [key, job] of waiting) {
    if (running.size >= MAX_RUNNING) return;
    if (Array.from(running.values()).filter((other) => other.driveId === job.driveId).length >= MAX_RUNNING_PER_DRIVE) continue;
    waiting.delete(key);
    running.set(key, job);
    void job.run(job.changed).finally(() => {
      running.delete(key);
      startNext();
    });
  }
}

async function compare(ctx: OpContext, prefix: string, recursive: boolean, changed: Set<string>): Promise<void> {
  const stored = await storedIn(ctx, prefix, recursive);

  // No await from here on: rows, `changed` and the result belong together.
  const diff = diffs.get(ctx.driveId) ?? new Map<string, LiveFile | null>();
  diffs.set(ctx.driveId, diff);
  const level = recursive ? { folders: [], files: rowsBelow(ctx, prefix) } : rowsIn(ctx, prefix);
  const rows = new Set(level.files.map((file) => file.path));
  for (const [path, file] of diff) {
    if (!path.startsWith(prefix)) continue;
    const cut = path.indexOf("/", prefix.length);
    // One level says nothing about single files further down, only whether their folder is still there.
    if (recursive || cut < 0 || (file && !stored.folders.has(path.slice(0, cut + 1)))) diff.delete(path);
  }
  const set = (path: string, file: LiveFile | null) => {
    if (!changed.has(path)) diff.set(path, file);
  };
  for (const file of stored.files) if (!rows.delete(file.path)) set(file.path, file);
  for (const path of rows) set(path, null);
  for (const name of level.folders) {
    const folder = `${prefix}${name}/`;
    if (!stored.folders.has(folder)) for (const { path } of rowsBelow(ctx, folder)) set(path, null);
  }
  // One object shows its folder, until a listing of the folder itself finds the rest.
  for (const file of stored.folders.values()) {
    if (!file) continue;
    if (hasRow(ctx, file.path)) diff.delete(file.path);
    else set(file.path, file);
  }
}

export interface StoredFolder {
  /** Every object below the prefix, or directly in it. */
  files: LiveFile[];
  /** For one level: each folder that holds an object, with one of its objects when no row shows the folder. */
  folders: Map<string, LiveFile | null>;
}

export async function storedIn(ctx: OpContext, prefix: string, recursive: boolean): Promise<StoredFolder> {
  const drive = getS3Key(ctx.orgId, ctx.driveId, "/");
  const toFile = ({ key, size, lastModified }: S3Object): LiveFile =>
    ({ path: "/" + key.slice(drive.length), size, modifiedAt: lastModified });

  const s3Prefix = getS3Key(ctx.orgId, ctx.driveId, prefix);
  const { objects, prefixes } = await ctx.s3.listObjects(s3Prefix, recursive ? undefined : { delimiter: "/" });
  const known = prefixes.length > 0 ? foldersWithObjects(ctx, prefix, rowsIn(ctx, prefix).folders) : new Set();
  const folders = new Map<string, LiveFile | null>();
  // A versioned bucket also reports folders that only hold deleted objects (MinIO does).
  await readFolders(prefixes, async (key) => {
    const folder = "/" + key.slice(drive.length);
    if (known.has(folder.slice(prefix.length, -1))) return folders.set(folder, null);
    const [object] = (await ctx.s3.listObjects(key, { maxKeys: 1 })).objects;
    if (object) folders.set(folder, toFile(object));
  });
  return { files: objects.filter(({ key }) => key !== s3Prefix).map(toFile), folders };
}
