import { workerSearch } from "./cancellation.js";
import type { Database } from "bun:sqlite";
import type { DB } from "../db/index.js";
import { hasLegacyFts } from "../db/fts-migration.js";
import {
  FTS_CONTENT_FOR_ROW_SQL,
  FTS_ROW_FOR_PATH_SQL,
  FTS_SNIPPET_FOR_ROW_SQL,
  FTS_SNIPPET_MAX_BYTES,
  ftsCandidateQuery,
  ftsQuery,
  ftsSnippetsForPaths,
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

/** `snippet` is absent on rows the worker only ranked. */
export type RankedFtsMatch = Omit<FtsMatch, "snippet"> & { snippet?: string };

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
let rowForPathSql = "";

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

// Ranking and snippets read one snapshot. Outside a transaction each statement
// sees the latest commit, so a file reindexed between the two (new rowid) would
// come back with an empty snippet. Inline, both run before any write can land.
let readSnapshot = null;

function runQuery(msg) {
  if (!readSnapshot) {
    readSnapshot = db.transaction((m) => (m.paths ? snippetsForPaths(m) : rankAndSnippet(m))).deferred;
  }
  return readSnapshot(msg);
}

function snippetFor(pattern, id, bytes) {
  if (bytes <= snippetMaxBytes) {
    const hit = prepare(snippetSql).get(pattern, id);
    return markedToHtml(hit ? hit.snippet : "");
  }
  const doc = prepare(contentSql).get(id);
  return doc ? plainSnippet(doc.content, pattern) : "";
}

function snippetsForPaths(msg) {
  return msg.paths.map((path) => {
    if (msg.cancelled && Atomics.load(msg.cancelled, 0)) return "";
    const row = prepare(rowForPathSql).get(msg.driveId, path);
    return row ? snippetFor(msg.pattern, row.id, row.bytes) : "";
  });
}

function rankAndSnippet(msg) {
  // The SQL text varies with pathPrefix (the prefix filter is baked in), so the
  // statement is cached per SQL string rather than prepared once at open.
  if (msg.rankOnly) return prepare(msg.sql).all(...msg.binds).map((row) => ({ path: row.path, rank: row.rank }));
  // Each step builds one snippet, so a cancelled search stops between rows.
  const out = [];
  for (const row of prepare(msg.sql).iterate(...msg.binds)) {
    if (msg.cancelled && Atomics.load(msg.cancelled, 0)) break;
    const snippet = row.snippet === null ? snippetFor(msg.pattern, row.id, row.bytes) : markedToHtml(row.snippet);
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
      rowForPathSql = cfg.rowForPathSql;
      db = new Database(msg.dbPath, { readonly: true });
      db.exec("PRAGMA busy_timeout = 5000");
      postMessage({ type: "ready" });
    } catch (err) {
      postMessage({ type: "failed", error: String((err && err.message) || err) });
    }
    return;
  }
  if (queue.push(msg) === 1) setImmediate(answerNext);
};

// Snippets go before rankings: a ranked search must not wait until every later
// search is ranked too. One request per turn, so that new messages get in.
const queue = [];
function answerNext() {
  const [msg] = queue.splice(Math.max(0, queue.findIndex((m) => m.paths)), 1);
  if (queue.length) setImmediate(answerNext);
  try {
    if (msg.cancelled && Atomics.load(msg.cancelled, 0)) return;
    postMessage({ id: msg.id, rows: runQuery(msg) });
  } catch (err) {
    postMessage({ id: msg.id, error: String((err && err.message) || err) });
  }
}
`;

export type { FtsMatch } from "./fts.js";

type Pending = {
  resolve: (rows: any) => void;
  reject: (err: Error) => void;
  // Kept so a request queued when the worker dies can still run inline.
  inline: () => unknown;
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
      rowForPathSql: FTS_ROW_FOR_PATH_SQL,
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
      p.resolve(p.inline());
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
 * inline on the caller's connection. Resolves to the same rows either way.
 */
export function runFts(db: DB, params: FtsWorkerParams, signal?: AbortSignal): Promise<FtsMatch[]> {
  const { sql, binds } = ftsCandidateQuery(params.pattern, params.driveId, params.pathPrefix);
  return onWorker(db, () => ftsQuery(db, params), { sql, binds, ...params }, signal);
}

/**
 * Like `runFts`, but the worker skips the snippets, which can cost more than
 * the ranking. Get them for the rows you return with `runFtsSnippets`. Inline
 * the rows arrive complete: only that path can merge the legacy table.
 */
export function runFtsRanking(db: DB, params: FtsWorkerParams, signal?: AbortSignal): Promise<RankedFtsMatch[]> {
  const { sql, binds } = ftsCandidateQuery(params.pattern, params.driveId, params.pathPrefix, true);
  return onWorker<RankedFtsMatch[]>(db, () => ftsQuery(db, params), { sql, binds, rankOnly: true, ...params }, signal);
}

/** Snippets for paths that `runFtsRanking` returned, in the same order. */
export function runFtsSnippets(
  db: DB,
  params: { pattern: string; driveId: string; paths: string[] },
  signal?: AbortSignal
): Promise<string[]> {
  return onWorker(db, () => ftsSnippetsForPaths(db, params), params, signal);
}

async function onWorker<T>(db: DB, inline: () => T, request: object, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const raw = (db as unknown as { $client: Database }).$client;
  const state = workers.get(raw);
  if (!state || state.broken || hasLegacyFts(raw)) return inline();
  const id = state.nextId++;
  return workerSearch(signal, (cancelled) => new Promise<T>((resolve, reject) => {
    state.pending.set(id, { resolve, reject, inline, signal });
    state.worker.postMessage({ id, cancelled, ...request });
  }), () => state.pending.delete(id));
}
