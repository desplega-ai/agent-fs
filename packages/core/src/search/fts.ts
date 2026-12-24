import type { DB } from "../db/index.js";
import { Database } from "bun:sqlite";
import { hasLegacyFts, LEGACY_FTS_TABLE } from "../db/fts-migration.js";

function getRawDb(db: DB): Database {
  return (db as any).$client as Database;
}

// `files_fts` is an external-content FTS5 table over `files_fts_docs`, kept in
// sync by triggers (see FTS_SCHEMA_SQL). Writers only touch the docs table,
// where (drive_id, path) is a unique index. Writing through the FTS table by
// `WHERE path = ?` would be a full scan: FTS5 can only use MATCH and rowid.

export function indexFile(
  db: DB,
  params: { path: string; driveId: string; content: string }
): void {
  const raw = getRawDb(db);
  raw.transaction(() => {
    raw
      .prepare("DELETE FROM files_fts_docs WHERE drive_id = ? AND path = ?")
      .run(params.driveId, params.path);
    raw
      .prepare(
        "INSERT INTO files_fts_docs(drive_id, path, content) VALUES (?, ?, ?)"
      )
      .run(params.driveId, params.path, params.content);
  })();
}

export function indexedContent(db: DB, params: { path: string; driveId: string }): string | null {
  const row = getRawDb(db).prepare("SELECT content FROM files_fts_docs WHERE drive_id = ? AND path = ?")
    .get(params.driveId, params.path) as { content: string } | null;
  return row?.content ?? null;
}

export function removeFromIndex(
  db: DB,
  params: { path: string; driveId: string }
): void {
  const raw = getRawDb(db);
  raw
    .prepare("DELETE FROM files_fts_docs WHERE drive_id = ? AND path = ?")
    .run(params.driveId, params.path);
}

/** One result set: the op caps at this, and the worker returns exactly this many. */
export const FTS_MAX_RESULTS = 50;

// Snippets are HTML fragments: document text is escaped and the only markup is
// the <b></b> around matches, so a client can render them as HTML. Matches are
// first marked with control characters (FTS5 snippet() cannot escape), then
// the text is escaped and the marks become tags.
export const MARK_OPEN = "\u0002";
export const MARK_CLOSE = "\u0003";
export const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Document text as an HTML-safe snippet with no highlight. */
export function escapeSnippetText(text: string): string {
  return text.replace(/[&<>"'\u0002\u0003]/g, (ch) => HTML_ESCAPES[ch] ?? "");
}

function markedToHtml(marked: string): string {
  return marked
    .replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch])
    .replaceAll(MARK_OPEN, "<b>")
    .replaceAll(MARK_CLOSE, "</b>");
}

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
function ftsTopRowsSql(pattern: string, pathPrefix?: string, rankOnly = false): string {
  const pathFilter = pathPrefix ? " AND instr(d.path, ?) = 1" : "";
  const snippet = rankOnly || NESTED_PATTERN.test(pattern)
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

/** Finds a document by path: a reindex between ranking and this lookup gives it a new rowid. */
export const FTS_ROW_FOR_PATH_SQL =
  `SELECT id, octet_length(content) AS bytes FROM files_fts_docs WHERE drive_id = ? AND path = ?`;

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
  pathPrefix?: string,
  rankOnly?: boolean
): { sql: string; binds: unknown[] } {
  if (!pathPrefix) return { sql: ftsTopRowsSql(pattern, undefined, rankOnly), binds: [pattern, driveId] };
  return {
    sql: ftsTopRowsSql(pattern, pathPrefix, rankOnly),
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

export interface FtsMatch {
  path: string;
  snippet: string;
  rank: number;
}

export function ftsQuery(
  db: DB,
  params: { pattern: string; driveId: string; pathPrefix?: string }
): FtsMatch[] {
  const raw = getRawDb(db);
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
  params: { pattern: string; driveId: string; pathPrefix?: string }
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

/** Snippets for documents ranked earlier, in the order of `paths`; empty when the document or its match is gone. */
export function ftsSnippetsForPaths(
  db: DB,
  params: { pattern: string; driveId: string; paths: string[] }
): string[] {
  const raw = getRawDb(db);
  return params.paths.map((path) => {
    const row = raw.query(FTS_ROW_FOR_PATH_SQL).get(params.driveId, path) as { id: number; bytes: number } | null;
    return row ? snippetFor(raw, params.pattern, row.id, row.bytes) : "";
  });
}

function snippetFor(raw: Database, pattern: string, id: number, bytes: number): string {
  if (bytes <= FTS_SNIPPET_MAX_BYTES) {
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

export const SNIPPET_BEFORE = 60;
export const SNIPPET_AFTER = 180;

/** A window of `content` around the first match of a term of `pattern`, HTML-escaped, matches in <b>. */
export function plainSnippet(content: string, pattern: string): string {
  const terms = queryTerms(pattern);
  const match = terms.length > 0 ? termRegex(terms, "iu").exec(content) : null;
  const at = match?.index ?? 0;

  let start = Math.max(0, at - SNIPPET_BEFORE);
  if (start > 0) {
    const space = content.indexOf(" ", start);
    if (space !== -1 && space < at) start = space + 1;
  }
  let end = Math.min(content.length, at + SNIPPET_AFTER);
  if (end < content.length) {
    const space = content.lastIndexOf(" ", end);
    if (space > at) end = space;
  }

  let text = content.slice(start, end).replace(/[\u0002\u0003]/g, "");
  if (terms.length > 0) text = text.replace(termRegex(terms, "giu"), `${MARK_OPEN}$&${MARK_CLOSE}`);
  return (start > 0 ? "..." : "") + markedToHtml(text) + (end < content.length ? "..." : "");
}

/**
 * Highlighting uses at most this many distinct terms. Regex cost grows faster
 * than linearly with the number of alternatives, so a query with thousands of
 * terms would take seconds per large document. Terms past the limit still
 * match in FTS5; they are only left out of the snippet window and highlight.
 */
export const MAX_SNIPPET_TERMS = 32;

/** Bare, distinct terms of an FTS5 query: no operators, column filters or quotes. A trailing `*` marks a prefix. */
function queryTerms(pattern: string): { text: string; prefix: boolean }[] {
  const terms: { text: string; prefix: boolean }[] = [];
  const seen = new Set<string>();
  // A `{` without its `}:` is matched too, up to the next `}`. Otherwise the scan
  // restarts at every later `{`, which is quadratic on a pattern with many of them.
  const stripped = pattern.replace(/\{[^}]*(\}\s*:)?|\b\w+\s*:/g, (match, close) =>
    match[0] === "{" && !close ? match.replace(/\b\w+\s*:/g, " ") : " "
  );
  for (const m of stripped.matchAll(/[\p{L}\p{N}]+(\*)?/gu)) {
    const text = m[0].replace(/\*$/, "");
    if (["AND", "OR", "NOT", "NEAR"].includes(text)) continue;
    const prefix = m[1] === "*";
    const key = `${text.toLowerCase()}${prefix ? "*" : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push({ text, prefix });
    if (terms.length === MAX_SNIPPET_TERMS) break;
  }
  return terms;
}

function termRegex(terms: { text: string; prefix: boolean }[], flags: string): RegExp {
  const alternatives = terms.map((t) => (t.prefix ? `${t.text}[\\p{L}\\p{N}]*` : t.text));
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}])`, flags);
}

/** The pre-0.13.1 internal-content table, queried only while its rows are migrated. */
function legacyFtsQuery(
  raw: Database,
  params: { pattern: string; driveId: string; pathPrefix?: string }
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
