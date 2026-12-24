import { workerSearch } from "./cancellation.js";
import type { Database } from "bun:sqlite";
import type { DB } from "../db/index.js";
import { hasLegacyFts } from "../db/fts-migration.js";
import {
  FTS_CONTENT_FOR_ROW_SQL,
  FTS_MAX_RESULTS,
  FTS_SNIPPET_FOR_ROW_SQL,
  FTS_SNIPPET_MAX_BYTES,
  ftsCandidateQuery,
  ftsQuery,
  ftsRankSql,
  hasStalePositions,
  HTML_ESCAPES,
  MARK_CLOSE,
  MARK_OPEN,
  MAX_SNIPPET_TERMS,
  SNIPPET_AFTER,
  SNIPPET_BEFORE,
  type FtsMatch,
} from "./fts.js";

/**
 * Runs the FTS query on a worker thread with its own read-only connection.
 *
 * FTS5 spends its time inside SQLite: the MATCH scan, the ORDER BY rank over
 * every candidate, and snippet() per returned row. On the main thread that is
 * time no other request gets — /health included — and the O(hits²) cases from
 * #96 are only mitigated, not gone. Vector KNN already runs off-thread
 * (vector-worker.ts); this does the same for keywords.
 *
 * The worker owns the whole query: step 1 (rank candidates) and step 2
 * (snippets), so the expensive part never touches the main thread, and it
 * returns plain rows, as it does for KNN.
 *
 * Two paths stay on the main thread, both deliberate:
 *
 * - While `files_fts_legacy` exists the result is a *merge* of two tables, and
 *   the not-yet-migrated rows are looked up by (drive_id, path) on the caller's
 *   connection. Migration is one-time and its rows are few, so merging inline
 *   is cheaper than shipping two result sets.
 * - With no started worker (tests, in-memory databases) `runFts` runs
 *   `ftsQuery` inline, exactly as before.
 */

export interface FtsWorkerParams {
  pattern: string;
  driveId: string;
  pathPrefix?: string;
}

// The worker is plain JavaScript in a string so it survives bundling into the
// single-file CLI: it needs only bun:sqlite.
//
// Nothing from fts.ts is interpolated or injected as source text here. The
// snippet helpers are written out literally below, and every limit, SQL string
// and escape sequence arrives in the "open" message, so the string carries no
// second copy of a constant that could drift. The three worker-local helpers
// (queryTerms, termRegex, plainSnippet) mirror fts.ts#plainSnippet exactly;
// fts-worker.test.ts pins the two paths to the same rows, so any divergence
// fails there rather than in production.
const WORKER_SOURCE = `
import { Database } from "bun:sqlite";

// Limits and SQL arrive in the "open" message: see the note above.
let markOpen = "\\u0002";
let markClose = "\\u0003";
let htmlEscapes = null;
let snippetBefore = 60;
let snippetAfter = 180;
let maxSnippetTerms = 32;
let snippetMaxBytes = 32768;
let snippetSql = "";
let contentSql = "";
let maxResults = 50;

function markedToHtml(marked) {
  return marked
    .replace(/[&<>"']/g, (ch) => htmlEscapes[ch] || ch)
    .replaceAll(markOpen, "<b>")
    .replaceAll(markClose, "</b>");
}

function queryTerms(pattern) {
  const terms = [];
  const seen = new Set();
  const stripped = pattern.replace(/\\{[^}]*(\\}\\s*:)?|\\b\\w+\\s*:/g, (match, close) =>
    match[0] === "{" && !close ? match.replace(/\\b\\w+\\s*:/g, " ") : " "
  );
  for (const m of stripped.matchAll(/[\\p{L}\\p{N}]+(\\*)?/gu)) {
    const text = m[0].replace(/\\*$/, "");
    if (["AND", "OR", "NOT", "NEAR"].includes(text)) continue;
    const prefix = m[1] === "*";
    const key = text.toLowerCase() + (prefix ? "*" : "");
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push({ text, prefix });
    if (terms.length === maxSnippetTerms) break;
  }
  return terms;
}

function termRegex(terms, flags) {
  const alternatives = terms.map((t) => (t.prefix ? t.text + "[\\\\p{L}\\\\p{N}]*" : t.text));
  return new RegExp("(?<![\\\\p{L}\\\\p{N}])(?:" + alternatives.join("|") + ")(?![\\\\p{L}\\\\p{N}])", flags);
}

// Same divider/window path as fts.ts#plainSnippet: regex finds the first match
// of any term, then a window is cut around it and matches are marked.
function plainSnippet(content, pattern) {
  const terms = queryTerms(pattern);
  const match = terms.length > 0 ? termRegex(terms, "iu").exec(content) : null;
  const at = match && match.index !== undefined ? match.index : 0;

  let start = Math.max(0, at - snippetBefore);
  if (start > 0) {
    const space = content.indexOf(" ", start);
    if (space !== -1 && space < at) start = space + 1;
  }
  let end = Math.min(content.length, at + snippetAfter);
  if (end < content.length) {
    const space = content.lastIndexOf(" ", end);
    if (space > at) end = space;
  }

  let text = content.slice(start, end).replace(/[\\u0002\\u0003]/g, "");
  if (terms.length > 0) text = text.replace(termRegex(terms, "giu"), markOpen + "$&" + markClose);
  return (start > 0 ? "..." : "") + markedToHtml(text) + (end < content.length ? "..." : "");
}

let db = null;
const stmts = new Map();

function prepare(sql) {
  let stmt = stmts.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    stmts.set(sql, stmt);
  }
  return stmt;
}

// Hybrid search and the web preview send quoted terms joined with OR. bm25
// floors the weight of a term found in half of all documents or more at 1e-6,
// so such a term decides only near ties, but it makes MATCH rank most of the
// index. Rank without it first. The lookup stops at half of the index entry and
// reads the same snapshot as the ranking, so it sees the same counts as bm25.
const TERM = '"(?:[^"]|"")*"';
const ANY_TERM = new RegExp("^" + TERM + "(?: OR " + TERM + ")+$");

function withoutCommonTerms(pattern) {
  if (!ANY_TERM.test(pattern)) return pattern;
  const half = Math.ceil(prepare("SELECT count(*) AS n FROM files_fts_docs").get().n / 2);
  const nth = prepare("SELECT rowid FROM files_fts WHERE content MATCH ? LIMIT 1 OFFSET ?");
  const rare = pattern.match(new RegExp(TERM, "g")).filter((term) => nth.get(term, half - 1) === null);
  return rare.join(" OR ") || pattern;
}

// The same rows in the same order as the full pattern, or null when the dropped
// terms decide: ranks too close to each other, or too few documents without them.
function rankWithoutCommonTerms(msg) {
  const rare = withoutCommonTerms(msg.pattern);
  if (rare === msg.pattern) return null;
  if (!prepare("SELECT 1 FROM files_fts_docs WHERE drive_id = ? LIMIT 1 OFFSET ?").get(msg.driveId, maxResults)) return null;
  // One row more than the limit, to see a tie across it.
  const top = prepare(msg.rankSql).all(rare, ...msg.binds.slice(1));
  // bm25 gives a term at most 2.2 (k1 + 1) times its weight.
  const near = 2.2e-6 * msg.pattern.match(new RegExp(TERM, "g")).length;
  if (top.length <= maxResults || top.some((row, i) => i > 0 && row.rank - top[i - 1].rank <= near)) return null;
  return top.slice(0, maxResults);
}

// Ranking and snippets read one snapshot. Outside a transaction each statement
// sees the latest commit, so a file reindexed between the two (new rowid) would
// come back with an empty snippet. Inline, both run before any write can land.
let readSnapshot = null;

function runQuery(msg) {
  if (!readSnapshot) readSnapshot = db.transaction(rankAndSnippet).deferred;
  return readSnapshot(msg);
}

function rankAndSnippet(msg) {
  const rows = rankWithoutCommonTerms(msg);
  if (msg.cancelled && Atomics.load(msg.cancelled, 0)) return [];
  // The SQL text varies with pathPrefix (the prefix filter is baked in), so the
  // statement is cached per SQL string rather than prepared once at open.
  // Each step builds one snippet, so a cancelled search stops between rows.
  const out = [];
  for (const row of rows ?? prepare(msg.sql).iterate(...msg.binds)) {
    if (msg.cancelled && Atomics.load(msg.cancelled, 0)) break;
    let snippet = "";
    if (row.snippet !== null) {
      snippet = markedToHtml(row.snippet);
    } else if (row.bytes <= snippetMaxBytes && !msg.stalePositions) {
      const hit = prepare(snippetSql).get(msg.pattern, row.id);
      snippet = markedToHtml(hit ? hit.snippet : "");
    } else {
      const doc = prepare(contentSql).get(row.id);
      snippet = doc ? plainSnippet(doc.content, msg.pattern) : "";
    }
    out.push({ path: row.path, snippet, rank: row.rank });
  }
  return out;
}

self.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === "open") {
    try {
      // Pull the config in here so the source above has no copy of it.
      const cfg = msg.cfg;
      markOpen = cfg.markOpen;
      markClose = cfg.markClose;
      htmlEscapes = cfg.htmlEscapes;
      snippetBefore = cfg.snippetBefore;
      snippetAfter = cfg.snippetAfter;
      maxSnippetTerms = cfg.maxSnippetTerms;
      snippetMaxBytes = cfg.snippetMaxBytes;
      snippetSql = cfg.snippetSql;
      contentSql = cfg.contentSql;
      maxResults = cfg.maxResults;
      db = new Database(msg.dbPath, { readonly: true });
      db.exec("PRAGMA busy_timeout = 5000");
      postMessage({ type: "ready" });
    } catch (err) {
      postMessage({ type: "failed", error: String((err && err.message) || err) });
    }
    return;
  }
  try {
    if (msg.cancelled && Atomics.load(msg.cancelled, 0)) return;
    postMessage({ id: msg.id, rows: runQuery(msg) });
  } catch (err) {
    postMessage({ id: msg.id, error: String((err && err.message) || err) });
  }
};
`;

export type { FtsMatch } from "./fts.js";

type Pending = {
  resolve: (rows: FtsMatch[]) => void;
  reject: (err: Error) => void;
  // Kept so a search queued when the worker dies can still run inline.
  db: DB;
  params: FtsWorkerParams;
  signal?: AbortSignal;
};

interface FtsWorker {
  worker: Worker;
  pending: Map<number, Pending>;
  nextId: number;
  broken: boolean;
}

const workers = new WeakMap<Database, FtsWorker>();

/** Starts the FTS worker for `sqlite`, the connection the server opened on `dbPath`. */
export function startFtsSearchWorker(
  sqlite: Database,
  dbPath: string,
  opts: { log?: (msg: string) => void } = {}
): void {
  if (workers.has(sqlite)) return;
  // The legacy-table merge is main-thread work; a worker would only duplicate it.
  if (hasLegacyFts(sqlite)) return;
  const log = opts.log ?? ((msg: string) => console.log(msg));
  const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
  const state: FtsWorker = { worker: new Worker(url), pending: new Map(), nextId: 1, broken: false };
  const fail = (reason: string) => {
    if (state.broken) return;
    state.broken = true;
    log(`fts search worker stopped (${reason}); searches run on the main thread`);
    stopAndRunPendingInline(state);
  };

  state.worker.onmessage = (event: MessageEvent) => {
    const msg = event.data;
    if (msg.type === "ready") return;
    if (msg.type === "failed") return fail(msg.error);
    const pending = state.pending.get(msg.id);
    if (!pending) return;
    state.pending.delete(msg.id);
    if (msg.error) pending.reject(new Error(msg.error));
    else pending.resolve(msg.rows);
  };
  state.worker.onerror = (event: ErrorEvent) => fail(event.message || "error");
  // Do not keep the process alive for the worker alone.
  (state.worker as Worker & { unref(): void }).unref();

  state.worker.postMessage({
    type: "open",
    dbPath,
    cfg: {
      markOpen: MARK_OPEN,
      markClose: MARK_CLOSE,
      htmlEscapes: HTML_ESCAPES,
      snippetBefore: SNIPPET_BEFORE,
      snippetAfter: SNIPPET_AFTER,
      maxSnippetTerms: MAX_SNIPPET_TERMS,
      snippetMaxBytes: FTS_SNIPPET_MAX_BYTES,
      snippetSql: FTS_SNIPPET_FOR_ROW_SQL,
      contentSql: FTS_CONTENT_FOR_ROW_SQL,
      maxResults: FTS_MAX_RESULTS,
    },
  });
  workers.set(sqlite, state);
}

/** Terminates the worker; searches already queued on it re-run inline, like every later one. */
function stopAndRunPendingInline(state: FtsWorker): void {
  state.broken = true;
  state.worker.terminate();
  for (const p of state.pending.values()) {
    try {
      p.signal?.throwIfAborted();
      p.resolve(ftsQuery(p.db, p.params));
    } catch (err) {
      p.reject(err as Error);
    }
  }
  state.pending.clear();
}

/** Stops the worker for `sqlite` (tests). */
export function stopFtsSearchWorker(sqlite: Database): void {
  const state = workers.get(sqlite);
  if (!state) return;
  stopAndRunPendingInline(state);
  workers.delete(sqlite);
}

/** True while a worker is running for `sqlite` (tests assert the off-thread path). */
export function ftsWorkerRunning(sqlite: Database): boolean {
  const state = workers.get(sqlite);
  return !!state && !state.broken;
}

/**
 * The keyword half of search: on the worker when one runs for `sqlite`, else
 * inline on the caller's connection. Resolves to the same rows either way; only
 * `rank` can differ, by up to 2.2e-6 per dropped term (see `rankWithoutCommonTerms`).
 */
export async function runFts(db: DB, params: FtsWorkerParams, signal?: AbortSignal): Promise<FtsMatch[]> {
  signal?.throwIfAborted();
  const raw = (db as unknown as { $client: Database }).$client;
  const state = workers.get(raw);
  if (!state || state.broken || hasLegacyFts(raw)) {
    return Promise.resolve(ftsQuery(db, params));
  }
  const id = state.nextId++;
  const { sql, binds } = ftsCandidateQuery(params.pattern, params.driveId, params.pathPrefix);
  return workerSearch(signal, (cancelled) => new Promise<FtsMatch[]>((resolve, reject) => {
    state.pending.set(id, { resolve, reject, db, params, signal });
    state.worker.postMessage({
      id, sql, rankSql: ftsRankSql(params.pathPrefix), binds, cancelled,
      stalePositions: hasStalePositions(params.pattern), ...params,
    });
  }), () => state.pending.delete(id));
}
