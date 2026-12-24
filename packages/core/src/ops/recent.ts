import type { Database } from "bun:sqlite";
import { eq, and, desc, gte, inArray, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, RecentParams, RecentResult } from "./types.js";
import { likePrefix, withLeadingSlash } from "./paths.js";

/** Up to this many versions, a sort beats walking the drive from its newest version. */
const MAX_SORTED_VERSIONS = 1_000;
/** Index lookups that may go into finding them. */
const MAX_LOOKUPS = 100;

const sameLetter = (a: string, b: string) =>
  a === b || (/[A-Za-z]/.test(a) && /[A-Za-z]/.test(b) && a.toLowerCase() === b.toLowerCase());

/**
 * The ids of the drive's versions under `prefix`, or null when there are many.
 * LIKE ignores ASCII case, so it cannot use an index on the path. This looks up
 * each spelling of the prefix that the drive holds instead. Every version has a
 * `files` row, deleted files too.
 */
function fewVersionsUnder(ctx: OpContext, prefix: string): number[] | null {
  const raw = (ctx.db as unknown as { $client: Database }).$client;
  // No UTF-8 text holds the byte ff, so it ends the range.
  const under = "FROM files WHERE drive_id = ?1 AND path >= ?2 AND path < ?2 || x'ff' ORDER BY path";
  const ends = raw.query<{ first: string | null; last: string }, [string, string]>(
    `SELECT (SELECT path ${under} LIMIT 1) AS first, (SELECT path ${under} DESC LIMIT 1) AS last`
  );
  const spellings: string[] = [];
  const starts = [""];
  for (let lookups = 0; starts.length > 0; lookups++) {
    if (lookups === MAX_LOOKUPS) return null;
    const { first, last } = ends.get(ctx.driveId, starts.pop()!)!;
    if (first === null) continue;
    // All paths of the range share what its first and last path share.
    let n = 0;
    while (n < prefix.length && n < first.length && first[n] === last[n] && sameLetter(first[n], prefix[n])) n++;
    const shared = first.slice(0, n);
    if (n === prefix.length) spellings.push(shared);
    else if (first[n] !== last[n]) {
      // A whole code point: SQLite cannot look up half an emoji.
      const char = String.fromCodePoint(prefix.codePointAt(n)!);
      const cases = /[A-Za-z]/.test(char) ? [char.toLowerCase(), char.toUpperCase()] : [char];
      starts.push(...cases.map((c) => shared + c));
    }
  }

  const find = raw.query(`SELECT path ${under} LIMIT ?3`);
  const paths = spellings.flatMap((start) => find.values(ctx.driveId, start, MAX_SORTED_VERSIONS + 1).flat());
  if (paths.length > MAX_SORTED_VERSIONS) return null;
  const ids = raw
    .query("SELECT id FROM file_versions WHERE drive_id = ?1 AND path IN (SELECT value FROM json_each(?2)) LIMIT ?3")
    .values(ctx.driveId, JSON.stringify(paths), MAX_SORTED_VERSIONS + 1)
    .flat() as number[];
  return ids.length > MAX_SORTED_VERSIONS ? null : ids;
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
    const ids = fewVersionsUnder(ctx, prefix);
    if (ids) {
      // Sort ids, not rows: a row can hold a large diff. Without the drive in
      // the filter, SQLite cannot pick the time index and walk the whole drive.
      const few = sql`${id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
      where = inArray(
        id,
        ctx.db.select({ id }).from(schema.fileVersions).where(and(few, since)).orderBy(desc(createdAt), id).limit(limit)
      );
    } else {
      where = and(where, sql`${path} LIKE ${likePrefix(prefix)} ESCAPE '\\'`);
    }
  }

  const rows = ctx.db
    .select()
    .from(schema.fileVersions)
    .where(where)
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
