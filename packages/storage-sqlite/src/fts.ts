import type { Database } from "bun:sqlite";
import {
  KEYWORD_MAX_RESULTS as FTS_MAX_RESULTS,
  markedToHtml,
  plainSnippet,
  type KeywordHit as FtsMatch,
  type KeywordQuery,
} from "@/storage";
import { hasLegacyFts, LEGACY_FTS_TABLE } from "./fts-migration.js";

const FTS5_SNIPPET_SQL = (table: string) =>
  `snippet(${table}, 1, char(2), char(3), '...', 32)`;

/**
 * With a group, NEAR() or ^ in the pattern, FTS5 can give a ranked row the match
 * positions of another row: wrong highlights, or "database disk image is malformed".
 */
const NESTED_PATTERN = /[(^]/;

/**
 * Step-1 SQL, shared by the main-thread and worker paths so the two cannot
 * answer a different query. Filter by literal, case-sensitive prefix before
 * ranking fills the result limit with matches from a sibling folder.
 *
 * FTS5 sorts by rank itself, so snippet() runs only for the rows returned, and
 * costs far less than a lookup by rowid, which runs the whole MATCH again.
 * `snippet` is NULL when step 2 must build it.
 */
function ftsTopRowsSql(pattern: string, pathPrefix?: string): string {
  const pathFilter = pathPrefix ? " AND instr(d.path, ?) = 1" : "";
  const snippet = NESTED_PATTERN.test(pattern)
    ? "NULL"
    : `CASE WHEN octet_length(d.content) <= ${FTS_SNIPPET_MAX_BYTES} THEN ${FTS5_SNIPPET_SQL("files_fts")} END`;
  return `SELECT f.rowid AS id, d.path AS path, f.rank AS rank, octet_length(d.content) AS bytes, ${snippet} AS snippet
       FROM files_fts AS f
       JOIN files_fts_docs AS d ON d.id = f.rowid
       WHERE f.content MATCH ? AND d.drive_id = ?${pathFilter}
       ORDER BY f.rank
       LIMIT ${FTS_MAX_RESULTS}`;
}

export const FTS_SNIPPET_FOR_ROW_SQL =
  `SELECT ${FTS5_SNIPPET_SQL("files_fts")} AS snippet FROM files_fts WHERE content MATCH ? AND rowid = ?`;

export const FTS_CONTENT_FOR_ROW_SQL = `SELECT content FROM files_fts_docs WHERE id = ?`;

/** A row from step 1: the rank candidates, plus what step 2 needs to build the snippet. */
interface FtsCandidateRow {
  id: number;
  path: string;
  rank: number;
  bytes: number;
  snippet: string | null;
}

export function ftsCandidateQuery(
  pattern: string,
  driveId: string,
  pathPrefix?: string
): { sql: string; binds: unknown[] } {
  if (!pathPrefix) return { sql: ftsTopRowsSql(pattern), binds: [pattern, driveId] };
  return {
    sql: ftsTopRowsSql(pattern, pathPrefix),
    binds: [pattern, driveId, pathPrefix],
  };
}

/**
 * FTS5 snippet() and highlight() cost O(hits²) per document: 8,000 hits of a
 * term in one document take 0.3 s, so a multi-MB CSV with a common word in
 * every row takes minutes. Larger documents get a snippet built here instead,
 * around the first match of a query term.
 */
export const FTS_SNIPPET_MAX_BYTES = 32 * 1024;

/**
 * With NEAR() under OR or NOT, FTS5 can give snippet() the match positions of
 * another row. It then marks the wrong words, or fails with "database disk image
 * is malformed" on a healthy database. Such a pattern gets the snippet built here.
 */
export function hasStalePositions(pattern: string): boolean {
  return /\bNEAR\b/.test(pattern) && /\b(OR|NOT)\b/.test(pattern);
}

export function ftsQuery(raw: Database, params: KeywordQuery): FtsMatch[] {
  const results = ftsQueryTable(raw, "files_fts", params);

  // During the one-time index migration the not-yet-copied rows still live in
  // the legacy table. Query it too, minus rows the new layout has superseded.
  if (!hasLegacyFts(raw)) return results;
  results.push(...ftsQueryTable(raw, LEGACY_FTS_TABLE, params));
  return results.sort((a, b) => a.rank - b.rank).slice(0, FTS_MAX_RESULTS);
}

/**
 * Rows of the legacy table that the new layout has not superseded: the file
 * still exists and has not been re-indexed into files_fts_docs since the
 * rename. Both checks are index lookups on the (few) MATCH candidates.
 */
export function legacyRowIsCurrent(table: string): string {
  return `
    AND EXISTS (SELECT 1 FROM files f
                WHERE f.drive_id = ${table}.drive_id AND f.path = ${table}.path AND f.is_deleted = 0)
    AND NOT EXISTS (SELECT 1 FROM files_fts_docs d
                    WHERE d.drive_id = ${table}.drive_id AND d.path = ${table}.path)`;
}

function ftsQueryTable(
  raw: Database,
  table: string,
  params: KeywordQuery
): FtsMatch[] {
  if (table === LEGACY_FTS_TABLE) return legacyFtsQuery(raw, params);

  // Step 1: the top rows by rank. drive_id and path come from the content table
  // by rowid: reading them through the FTS table would load each matching
  // document in full. octet_length() reads only the row header.
  const { sql, binds } = ftsCandidateQuery(params.pattern, params.driveId, params.pathPrefix);
  const top = raw.prepare(sql).all(...(binds as any[])) as FtsCandidateRow[];

  // Step 2: the snippets that step 1 left out.
  return top.map((row) => ({
    path: row.path,
    snippet: row.snippet === null ? snippetFor(raw, params.pattern, row.id, row.bytes) : markedToHtml(row.snippet),
    rank: row.rank,
  }));
}

function snippetFor(raw: Database, pattern: string, id: number, bytes: number): string {
  if (bytes <= FTS_SNIPPET_MAX_BYTES && !hasStalePositions(pattern)) {
    const row = raw
      .query(FTS_SNIPPET_FOR_ROW_SQL)
      .get(pattern, id) as { snippet: string } | null;
    return markedToHtml(row?.snippet ?? "");
  }
  const row = raw.query(FTS_CONTENT_FOR_ROW_SQL).get(id) as
    | { content: string }
    | null;
  return row ? plainSnippet(row.content, pattern) : "";
}

/** The pre-0.13.1 internal-content table, queried only while its rows are migrated. */
function legacyFtsQuery(
  raw: Database,
  params: KeywordQuery
): FtsMatch[] {
  const table = LEGACY_FTS_TABLE;
  // FTS5 MATCH requires content columns only (not UNINDEXED ones).
  // Filter by drive_id and path prefix after the MATCH.
  const pathFilter = params.pathPrefix ? " AND instr(path, ?) = 1" : "";
  const sql = `
    SELECT path, ${FTS5_SNIPPET_SQL(table)} as snippet, rank
    FROM ${table}
    WHERE content MATCH ? AND drive_id = ?${pathFilter}${legacyRowIsCurrent(table)}
    ORDER BY rank
    LIMIT ${FTS_MAX_RESULTS}
  `;
  const binds: unknown[] = [params.pattern, params.driveId];
  if (params.pathPrefix) binds.push(params.pathPrefix);
  const rows = raw.prepare(sql).all(...(binds as any[])) as FtsMatch[];
  return rows.map((row) => ({ ...row, snippet: markedToHtml(row.snippet ?? "") }));
}
