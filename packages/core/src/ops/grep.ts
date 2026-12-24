import { Database } from "bun:sqlite";
import type { OpContext } from "./types.js";
import { likePrefix, normalizePath, normalizePrefix } from "./paths.js";
import { hasLegacyFts, LEGACY_FTS_TABLE } from "../db/fts-migration.js";
import { legacyRowIsCurrent } from "../search/fts.js";
import { ValidationError } from "../errors.js";
import { waitForSearch } from "../search/cancellation.js";

export interface GrepParams {
  pattern: string;
  path: string;
}

export interface GrepMatch {
  path: string;
  lineNumber: number;
  content: string;
}

export interface GrepResult {
  matches: GrepMatch[];
}

const GREP_TIMEOUT_MS = 10_000;

/**
 * Up to this length the slowest pattern measured takes 4 ms to compile, so an
 * invalid one fails before the query and the worker. The time can grow with the
 * square of the length, so only the worker compiles a longer one.
 */
const MAX_COMPILE_HERE = 2_000;

// Anything other than an AgentFSError reaches the error handler mapped to a 500,
// so the SyntaxError has to become a ValidationError.
function invalidPattern(pattern: string, reason: string): ValidationError {
  return new ValidationError(`grep pattern "${pattern}" is not a valid regular expression: ${reason}`, {
    field: "pattern",
    suggestion: "Escape special characters like ( [ * with a backslash for a literal search",
  });
}

// Compiling, reading and matching run on a worker thread. A drive can hold
// hundreds of megabytes of text, a long pattern can take seconds to compile, and
// some patterns backtrack for seconds on a short line: on the main thread, each
// blocks every other request. Plain JavaScript in a string so it survives
// bundling into the single-file CLI.
//
// "start" and "stop" run the clock of the time limit, which does not cover
// reading.
//
// The worker reads every row and closes its connection before it matches. A
// pattern that never ends keeps its thread after terminate(), and a read still
// open there would stop SQLite from ever emptying the write-ahead log.
const WORKER_SOURCE = `
import { Database } from "bun:sqlite";

function readFiles({ dbPath, sql, binds }) {
  const db = new Database(dbPath, { readonly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  const files = db.query(sql).all(...binds);
  db.close();
  return files;
}

self.onmessage = (event) => {
  const { pattern, query } = event.data;
  postMessage("start");
  let regex;
  try {
    regex = new RegExp(pattern);
  } catch (err) {
    postMessage({ invalid: err.message });
    return;
  }
  postMessage("stop");
  const files = query ? readFiles(query) : event.data.files;
  postMessage("start");
  const matches = [];
  for (const file of files) {
    const lines = file.content.split("\\n");
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        matches.push({ path: file.path, lineNumber: i + 1, content: lines[i] });
      }
    }
  }
  postMessage(matches);
};
`;

let workerUrl: string | undefined;

type GrepInput =
  | { query: { dbPath: string; sql: string; binds: string[] } }
  | { files: Array<{ path: string; content: string }> };

async function matchInWorker(pattern: string, input: GrepInput, timeoutMs: number, signal?: AbortSignal): Promise<GrepMatch[]> {
  signal?.throwIfAborted();
  workerUrl ??= URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
  const worker = new Worker(workerUrl);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // True until the worker says that it closed the database, or that it never opens it.
  let reading = true;
  let compiled = false;
  const stop = () => {
    clearTimeout(timer);
    // Also stops a pattern that is still running after the timeout.
    worker.terminate();
  };
  const matches = new Promise<GrepMatch[]>((resolve, reject) => {
    // The timer runs while the worker compiles or matches, never while it reads.
    const timedOut = () => {
      stop();
      reject(
        new ValidationError(`grep pattern did not finish within ${timeoutMs / 1000}s`, {
          field: "pattern",
          suggestion: "Simplify the pattern (avoid nested quantifiers) or narrow the path",
        })
      );
    };
    worker.onmessage = ({ data }: MessageEvent) => {
      if (data === "stop") {
        compiled = true;
        clearTimeout(timer);
      } else if (data === "start") {
        // The second "start" means that the read is done: the worker matches now.
        if (compiled) reading = false;
        if (!reading && signal?.aborted) stop();
        else timer = setTimeout(timedOut, timeoutMs);
      } else {
        reading = false;
        if (data.invalid === undefined) resolve(data);
        else reject(invalidPattern(pattern, data.invalid));
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      stop();
      reject(new Error(event.message || "grep worker failed"));
    };
    worker.postMessage({ pattern, ...input });
  });
  return waitForSearch(matches, signal).finally(() => {
    // Let an abandoned worker finish its read and close the database first.
    if (!reading) stop();
  });
}

export async function grep(
  ctx: OpContext,
  params: GrepParams,
  timeoutMs = GREP_TIMEOUT_MS
): Promise<GrepResult> {
  if (params.pattern.length <= MAX_COMPILE_HERE) {
    try {
      // The result itself is unused; the worker recompiles.
      void new RegExp(params.pattern);
    } catch (err) {
      throw invalidPattern(params.pattern, err instanceof Error ? err.message : String(err));
    }
  }
  const pathPattern = likePrefix(normalizePrefix(params.path));
  const raw = (ctx.db as any).$client as Database;

  // Read content from the local search index instead of fetching each file
  // from S3. files_fts_docs holds the full text and is indexed by (drive, path).
  const sql = "SELECT path, content FROM files_fts_docs WHERE drive_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')";
  // The path can name one file or a folder.
  const binds = [ctx.driveId, normalizePath(params.path), pathPattern];
  const legacyIndex = hasLegacyFts(raw);

  // The worker cannot open an in-memory database, and the legacy table can go
  // away while it runs. Both cases read here and post the rows.
  if (raw.filename !== ":memory:" && !legacyIndex) {
    const query = { dbPath: raw.filename, sql, binds };
    return { matches: await matchInWorker(params.pattern, { query }, timeoutMs, ctx.signal) };
  }

  const files = raw.prepare(sql).all(...binds) as Array<{ path: string; content: string }>;

  // During the one-time index migration, rows not yet copied still live in
  // the legacy table, minus the ones the new layout has superseded.
  if (legacyIndex) {
    const legacy = raw
      .prepare(
        `SELECT path, content FROM ${LEGACY_FTS_TABLE}
         WHERE drive_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')${legacyRowIsCurrent(LEGACY_FTS_TABLE)}`
      )
      .all(...binds) as Array<{ path: string; content: string }>;
    files.push(...legacy);
  }

  return { matches: await matchInWorker(params.pattern, { files }, timeoutMs, ctx.signal) };
}
