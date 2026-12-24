import type { Database } from "bun:sqlite";
import type { OpContext } from "./types.js";
import { compareLater, storageDiff, storedIn } from "./storage-diff.js";

/** A file in a listing. An object without a row has no author. */
export interface LiveFile {
  path: string;
  size: number;
  author?: string;
  modifiedAt: Date;
}

export interface FolderListing {
  folders: string[];
  files: LiveFile[];
}

// The literal terms match the partial index idx_files_live_drive_path.
export const LIVE_ROWS = `SELECT path, size, author, modified_at AS modifiedAt FROM files
  WHERE drive_id = ? AND path >= ? AND path < ? AND is_deleted = 0 AND path NOT LIKE '%/' ORDER BY path`;

type Row = Omit<LiveFile, "modifiedAt"> & { modifiedAt: number };
const toFile = (row: Row): LiveFile => ({ ...row, modifiedAt: new Date(row.modifiedAt * 1000) });
const sqliteOf = (ctx: OpContext) => (ctx.db as unknown as { $client: Database }).$client;
/** The first path after every path below the directory prefix `dir`, which ends in `/`. */
const endOf = (dir: string) => dir.slice(0, -1) + "0";
/** The order of SQLite and of a bucket. UTF-16 order differs. */
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Every live row below the directory prefix `prefix`, in path order. */
export function rowsBelow(ctx: OpContext, prefix: string): LiveFile[] {
  return sqliteOf(ctx).query<Row, string[]>(LIVE_ROWS).all(ctx.driveId, prefix, endOf(prefix)).map(toFile);
}

export function hasRow(ctx: OpContext, path: string): boolean {
  return sqliteOf(ctx).query<Row, string[]>(LIVE_ROWS).get(ctx.driveId, path, path + "\0") !== null;
}

/** The names among `folders`, all directly in `prefix`, that hold a file whose object is not gone. */
export function foldersWithObjects(ctx: OpContext, prefix: string, folders: string[]): Set<string> {
  const gone = new Map<string, number>();
  for (const [path, file] of storageDiff(ctx, prefix)) {
    const cut = path.indexOf("/", prefix.length);
    const name = path.slice(prefix.length, cut);
    if (file === null && cut > 0) gone.set(name, (gone.get(name) ?? 0) + 1);
  }
  const count = sqliteOf(ctx).query<{ n: number }, string[]>(`SELECT count(*) AS n FROM (${LIVE_ROWS})`);
  return new Set(folders.filter((name) => {
    const folder = `${prefix}${name}/`;
    return !gone.has(name) || count.get(ctx.driveId, folder, endOf(folder))!.n > gone.get(name)!;
  }));
}

/** The live rows directly in the directory prefix `prefix`, and the names of its folders, in path order. */
export function rowsIn(ctx: OpContext, prefix: string): FolderListing {
  const query = sqliteOf(ctx).query<Row, (string | number)[]>(`${LIVE_ROWS} LIMIT ?`);
  const folders: string[] = [];
  const files: LiveFile[] = [];
  let from = prefix;
  // Seek past each folder instead of reading the files in it. One row is enough
  // to find the next folder; a run of files reads in growing batches.
  let limit = 1;
  for (;;) {
    const rows = query.all(ctx.driveId, from, endOf(prefix), limit);
    const nested = rows.findIndex((row) => row.path.includes("/", prefix.length));
    for (const row of nested < 0 ? rows : rows.slice(0, nested)) files.push(toFile(row));
    if (nested >= 0) {
      const { path } = rows[nested];
      const folder = path.slice(0, path.indexOf("/", prefix.length) + 1);
      if (folder.length > prefix.length + 1) folders.push(folder.slice(prefix.length, -1));
      from = endOf(folder);
      limit = 1;
    } else if (rows.length < limit) {
      return { folders, files };
    } else {
      from = rows[rows.length - 1].path + "\0";
      limit = Math.min(limit * 8, 1000);
    }
  }
}

/**
 * Every file below `prefix`, in path order. A path that ends in `/` is the
 * marker of an empty folder. Rows answer at once and storage is compared
 * afterwards; without any row, storage answers itself.
 */
export async function liveFiles(ctx: OpContext, prefix: string): Promise<LiveFile[]> {
  const rows = rowsBelow(ctx, prefix);
  if (rows.length === 0) return (await storedIn(ctx, prefix, true)).files;
  compareLater(ctx, prefix, true);
  const diff = new Map(storageDiff(ctx, prefix));
  if (diff.size === 0) return rows;
  const files = rows.filter(({ path }) => !diff.has(path));
  for (const file of diff.values()) if (file) files.push(file);
  return files.sort((a, b) => byBytes(a.path, b.path));
}

/** The files and folders directly in `prefix`, in path order. Answers like {@link liveFiles}. */
export async function listFolder(ctx: OpContext, prefix: string): Promise<FolderListing> {
  const level = rowsIn(ctx, prefix);
  if (level.folders.length === 0 && level.files.length === 0) {
    const stored = await storedIn(ctx, prefix, false);
    return { folders: Array.from(stored.folders.keys(), (path) => path.slice(prefix.length, -1)).filter(Boolean), files: stored.files };
  }
  compareLater(ctx, prefix, false);
  const diff = storageDiff(ctx, prefix);
  if (diff.length === 0) return level;
  const folders = foldersWithObjects(ctx, prefix, level.folders);
  const files = new Map(level.files.map((file) => [file.path, file]));
  for (const [path, file] of diff) {
    const cut = path.indexOf("/", prefix.length);
    if (cut < 0) file ? files.set(path, file) : files.delete(path);
    else if (file && cut > prefix.length) folders.add(path.slice(prefix.length, cut));
  }
  return {
    folders: Array.from(folders, (name) => `${name}/`).sort(byBytes).map((name) => name.slice(0, -1)),
    files: Array.from(files.values()).sort((a, b) => byBytes(a.path, b.path)),
  };
}
