import { eq, and, desc, gte, inArray, lt, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, RecentParams, RecentResult } from "./types.js";
import { withLeadingSlash } from "./paths.js";

/** Up to this many versions, a sort beats walking the drive from its newest version. */
const MAX_SORTED_VERSIONS = 1_000;
/** Index lookups that may go into finding them. */
const MAX_LOOKUPS = 100;
/** The highest code point, which Unicode keeps out of text, ends the range of a prefix. */
const LAST = "\u{10FFFF}";

const sameLetter = (a: string, b: string) =>
  a === b || (/[A-Za-z]/.test(a) && /[A-Za-z]/.test(b) && a.toLowerCase() === b.toLowerCase());

/**
 * The ids of the drive's versions under `prefix`, or null when there are many.
 * LIKE ignores ASCII case, so it cannot use an index on the path. This looks up
 * each spelling of the prefix that the drive holds instead. Every version has a
 * `files` row, deleted files too.
 */
async function fewVersionsUnder({ db, driveId }: OpContext, prefix: string): Promise<number[] | null> {
  const { files, fileVersions } = schema;
  const under = (start: string) => and(eq(files.driveId, driveId), gte(files.path, start), lt(files.path, start + LAST));
  const ends = (start: string) => db.get<{ first: string | null; last: string }>(sql`SELECT
    (SELECT path FROM files WHERE ${under(start)} ORDER BY path LIMIT 1) AS first,
    (SELECT path FROM files WHERE ${under(start)} ORDER BY path DESC LIMIT 1) AS last`);
  const spellings: string[] = [];
  let starts = [""];
  for (let lookups = 0; starts.length > 0; ) {
    lookups += starts.length;
    if (lookups > MAX_LOOKUPS) return null;
    const ranges = await Promise.all(starts.map(ends));
    starts = [];
    for (const { first, last } of ranges) {
      if (first === null) continue;
      // All paths of the range share what its first and last path share.
      let n = 0;
      while (n < prefix.length && n < first.length && first[n] === last[n] && sameLetter(first[n], prefix[n])) n++;
      const shared = first.slice(0, n);
      if (n === prefix.length) spellings.push(shared);
      else if (first[n] !== last[n]) {
        // A whole code point: a database cannot look up half an emoji.
        const char = String.fromCodePoint(prefix.codePointAt(n)!);
        const cases = /[A-Za-z]/.test(char) ? [char.toLowerCase(), char.toUpperCase()] : [char];
        starts.push(...cases.map((c) => shared + c));
      }
    }
  }

  const found = await Promise.all(spellings.map((start) =>
    db.select({ path: files.path }).from(files).where(under(start)).orderBy(files.path).limit(MAX_SORTED_VERSIONS + 1).all()));
  const paths = found.flat().map((row) => row.path);
  if (paths.length > MAX_SORTED_VERSIONS) return null;
  const ids = await db.select({ id: fileVersions.id }).from(fileVersions)
    .where(and(eq(fileVersions.driveId, driveId), db.oneOf(fileVersions.path, paths)))
    .limit(MAX_SORTED_VERSIONS + 1).all();
  return ids.length > MAX_SORTED_VERSIONS ? null : ids.map((row) => row.id);
}

export async function recent(
  ctx: OpContext,
  params: RecentParams
): Promise<RecentResult> {
  const limit = params.limit ?? 50;

  const { driveId, path, createdAt, id } = schema.fileVersions;
  const since = params.since && gte(createdAt, params.since);
  // One where() for all filters: a second call replaces the first.
  let where = and(eq(driveId, ctx.driveId), since);
  if (params.path) {
    // SQLite stores half an emoji as U+FFFD, so compare with that.
    const prefix = Buffer.from(withLeadingSlash(params.path)).toString();
    const ids = await fewVersionsUnder(ctx, prefix);
    if (ids) {
      // Sort ids, not rows: a row can hold a large diff. Without the drive in
      // the filter, SQLite cannot pick the time index and walk the whole drive.
      where = inArray(
        id,
        ctx.db.select({ id }).from(schema.fileVersions).where(and(ctx.db.oneOf(id, ids), since)).orderBy(desc(createdAt), id).limit(limit)
      );
    } else {
      where = and(where, ctx.db.hasPrefix(path, prefix));
    }
  }

  const rows = await ctx.db
    .select()
    .from(schema.fileVersions)
    .where(where)
    // Ties on the one-second timestamp: id order, which the recent index gives for free.
    .orderBy(desc(createdAt), id)
    .limit(limit)
    .all();

  return {
    entries: rows.map((r) => ({
      path: r.path,
      version: r.version,
      author: r.author,
      createdAt: r.createdAt,
      operation: r.operation,
      message: r.message ?? undefined,
      diffSummary: r.diffSummary ?? undefined,
      size: r.size ?? undefined,
    })),
  };
}
