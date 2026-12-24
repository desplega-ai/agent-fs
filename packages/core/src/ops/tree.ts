import { eq, and, gte, inArray, lt, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, TreeParams, TreeResult, TreeEntry } from "./types.js";
import { getS3Key } from "./versioning.js";
import { normalizePrefix } from "./paths.js";
import { foldersWithoutLiveRow, liveFolderPrefixes, readFolders } from "./path-kind.js";
import type { S3Object } from "../storage/adapter.js";
import { LocalStorageAdapter } from "../storage/local-adapter.js";

/**
 * One-level listings a depth-limited tree may send per 1,000 files it does not
 * have to read. In a bucket, a page of 1,000 files costs as much client CPU as
 * about 20 one-level listings, so a walk that gives up late still adds little.
 * On local storage, one listing costs about as much as reading 20 files.
 */
const LISTINGS_PER_1000_FILES = { bucket: 4, local: 50 };

/** The path segments of a storage key below `s3Prefix`. */
const segments = (key: string, s3Prefix: string) =>
  key.slice(s3Prefix.length).split("/").filter(Boolean);

/** How many live files lie more than `depth` levels below the directory prefix `dir` (ends in `/`). */
function countDeeperFiles(ctx: OpContext, dir: string, depth: number): number {
  const { path } = schema.files;
  const levels = dir.split("/").length - 2 + depth;
  // The literal terms match the partial live-file index, so SQLite reads index
  // entries only. The upper bound is `dir` with its last `/` bumped to `0`.
  return ctx.db
    .select({ count: sql<number>`count(*)` })
    .from(schema.files)
    .where(and(
      eq(schema.files.driveId, ctx.driveId),
      gte(path, dir),
      lt(path, dir.slice(0, -1) + "0"),
      sql`${schema.files.isDeleted} = 0 and ${path} not like '%/'`,
      sql`length(${path}) - length(replace(${path}, '/', '')) > ${levels}`,
    ))
    .get()!.count;
}

/**
 * Objects that name every entry down to `depth`, in key order. It lists one
 * level at a time, so it never reads the files below the limit. When that needs
 * more requests than those files are worth, it returns the flat listing: deeper
 * keys included, because they name the folders at the limit.
 */
async function listToDepth(
  ctx: OpContext,
  prefix: string,
  s3Prefix: string,
  depth: number
): Promise<S3Object[]> {
  const local = ctx.s3 instanceof LocalStorageAdapter;
  const budget = (countDeeperFiles(ctx, prefix, depth) / 1000) * LISTINGS_PER_1000_FILES[local ? "local" : "bucket"];

  const found: S3Object[] = [];
  let listings = 0;
  let level = [s3Prefix];
  while (level.length > 0) {
    listings += level.length;
    if (listings > budget) return (await ctx.s3.listObjects(s3Prefix, { abortSignal: ctx.signal })).objects;
    const results = await readFolders(level, (folder) => ctx.s3.listObjects(folder, { delimiter: "/", abortSignal: ctx.signal }));

    const prefixes = results.flatMap((result) => result.prefixes);
    const unproven = foldersWithoutLiveRow(ctx, prefixes);
    listings += unproven.length;
    if (listings > budget) return (await ctx.s3.listObjects(s3Prefix, { abortSignal: ctx.signal })).objects;
    const folders = await liveFolderPrefixes(ctx, prefixes, unproven);

    for (const { objects } of results) for (const object of objects) found.push(object);
    // A folder reads like a marker object, so an unlisted one still shows.
    for (const key of folders) found.push({ key, size: 0, lastModified: new Date(0) });
    level = folders.filter((folder) => segments(folder, s3Prefix).length < depth);
  }
  // The order of the flat listing: UTF-16 on local storage, UTF-8 bytes in a bucket.
  return found.sort(local
    ? (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    : (a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
}

export async function tree(
  ctx: OpContext,
  params: TreeParams
): Promise<TreeResult> {
  const prefix = normalizePrefix(params.path ?? "/");
  const s3Prefix = getS3Key(ctx.orgId, ctx.driveId, prefix);
  const depth = params.depth ?? Infinity;

  const objects = params.depth === undefined
    ? (await ctx.s3.listObjects(s3Prefix, { abortSignal: ctx.signal })).objects
    : await listToDepth(ctx, prefix, s3Prefix, depth);

  // Fetch only metadata for files that the tree returns.
  const paths = Array.from(new Set(objects
    .filter((object) => !object.key.endsWith("/"))
    .map((object) => segments(object.key, s3Prefix))
    .filter((parts) => parts.length <= depth)
    .map((parts) => prefix + parts.join("/"))));
  const dbFileMap = new Map<string, { size: number; author: string; modifiedAt: Date }>();
  for (let offset = 0; offset < paths.length; offset += 400) {
    const rows = ctx.db
      .select({
        path: schema.files.path,
        size: schema.files.size,
        author: schema.files.author,
        modifiedAt: schema.files.modifiedAt,
      })
      .from(schema.files)
      .where(and(
        eq(schema.files.driveId, ctx.driveId),
        inArray(schema.files.path, paths.slice(offset, offset + 400)),
        eq(schema.files.isDeleted, false),
      ))
      .all();
    for (const row of rows) dbFileMap.set(row.path, row);
  }

  // Build tree from flat S3 keys
  const root: TreeEntry[] = [];
  // Folder lookup per sibling array, so nesting stays linear in the key count.
  const dirIndex = new Map<TreeEntry[], Map<string, TreeEntry>>();
  const findOrCreateDir = (siblings: TreeEntry[], name: string): TreeEntry => {
    let dirs = dirIndex.get(siblings);
    if (!dirs) {
      dirs = new Map();
      dirIndex.set(siblings, dirs);
    }
    let dir = dirs.get(name);
    if (!dir) {
      dir = { name, type: "directory", children: [] };
      siblings.push(dir);
      dirs.set(name, dir);
    }
    return dir;
  };

  for (const obj of objects) {
    const relativePath = obj.key.slice(s3Prefix.length);
    if (!relativePath) continue;

    const parts = segments(obj.key, s3Prefix);
    if (parts.length === 0) continue;
    // A deeper key names the folder at the depth limit.
    const isCut = parts.length > depth;
    if (isCut) parts.length = depth;

    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const isDir = !isLast || isCut || relativePath.endsWith("/");

      if (isDir && !isLast) {
        // Create an intermediate directory only once.
        const dir = findOrCreateDir(current, part);
        if (!dir.children) dir.children = [];
        current = dir.children;
      } else if (isDir && isLast) {
        // Trailing-slash directory entry, or a folder at the depth limit
        findOrCreateDir(current, part);
      } else {
        // File entry
        const fullPath = prefix + parts.slice(0, i + 1).join("/");
        const dbFile = dbFileMap.get(fullPath);
        const entry: TreeEntry = {
          name: part,
          type: "file",
          size: dbFile?.size ?? obj.size,
        };
        if (dbFile?.author) entry.author = dbFile.author;
        if (dbFile?.modifiedAt ?? obj.lastModified) {
          entry.modifiedAt = dbFile?.modifiedAt ?? obj.lastModified;
        }
        current.push(entry);
      }
    }
  }

  return { tree: root };
}
