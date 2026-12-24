import corePackage from "../../package.json";
import checkpointSource from "./hnsw-checkpoint.mjs" with { type: "text" };
import hnswSource from "./hnsw.mjs" with { type: "text" };
import { workerSearch, workerTimes } from "./cancellation.js";
import { withSpan, type OtelSpan } from "../otel.js";
import type { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";

/**
 * Runs the vector KNN query on a worker thread with its own read-only
 * connection. When HNSW is unavailable, an exact scan takes hundreds of
 * milliseconds on a large index, and tens of seconds for the first scan after
 * a restart, while the table is read from disk. On the main thread that
 * blocked every request, health checks included.
 *
 * For small first passes the worker can reuse recent hits until the next
 * commit. During synchronous native index I/O, a second read-only worker
 * answers exact queries without waiting for the graph.
 *
 * Without a started worker (tests, in-memory databases), `runKnn` runs the
 * query inline on the caller's connection.
 */

export type ChunkHit = { chunk_id: number; distance: number };

export interface KnnParams {
  query: Float32Array;
  driveId: string;
  excludedPaths: string[];
  k: number;
}

const KNN_SQL = `SELECT chunk_id, distance
FROM chunk_vectors
WHERE embedding MATCH ?
  AND chunk_id IN (
    SELECT chunks.id
    FROM content_chunks AS chunks
    INNER JOIN files
      ON files.drive_id = chunks.drive_id
     AND files.path = chunks.file_path
    WHERE chunks.drive_id = ?
      AND files.is_deleted = 0
      AND chunks.file_path NOT IN (
        SELECT value FROM json_each(?)
      )
  )
ORDER BY distance
LIMIT ?`;

// KNN_SQL compares the query with the vectors of every drive in the database
// and filters afterwards. A small drive has few chunks to look up one by one.
// KNN_SQL gives the newest of several equal distances first, so this does too.
const SMALL_DRIVE_KNN_SQL = `SELECT c.id AS chunk_id, vec_distance_L2(v.embedding, ?) AS distance
FROM content_chunks AS c
CROSS JOIN files AS f ON f.drive_id = c.drive_id AND f.path = c.file_path
CROSS JOIN chunk_vectors AS v ON v.chunk_id = c.id
WHERE c.drive_id = ?
  AND f.is_deleted = 0
  AND c.file_path NOT IN (
    SELECT value FROM json_each(?)
  )
ORDER BY distance, c.id DESC
LIMIT ?`;

// vec0 stores 1,024 vectors per block and scans every block. A lookup reads its
// block from the start, half of it on average, so 2 lookups per block read about
// as much as the scan. The last block can be nearly empty.
const IS_SMALL_DRIVE_SQL = `SELECT NOT EXISTS (
  SELECT 1 FROM content_chunks WHERE drive_id = ?
  LIMIT 1 OFFSET (SELECT 2 * (count(*) - 1) FROM chunk_vectors_chunks)
) AS small`;

// The worker is plain JavaScript in a string so it survives bundling into the
// single-file CLI. The caller resolves the optional native module.
const WORKER_SOURCE = `
import { Database } from "bun:sqlite";
${checkpointSource}
${hnswSource}

// The parent switches routing before acknowledging. Earlier requests are
// already ahead of the acknowledgement in this worker's queue.
const io = new Map();
let nextIO = 0;
function runIO(fn) {
  return new Promise((resolve, reject) => {
    const id = ++nextIO;
    io.set(id, () => {
      try { resolve(fn()); }
      catch (error) { reject(error); }
      finally { postMessage({ type: "io-done" }); }
    });
    postMessage({ type: "io-start", id });
  });
}

let knn, smallDriveKnn, isSmallDrive, version, lastVersion, approximate;
// Cover the default Hybrid pool (30 files x 8 chunks), but bound memory
// even for large limits or follow-up scans with many excluded paths.
const MAX_CACHED_HITS = 256;
const MAX_QUERIES = 32;
const recent = new Map();

// The connection is read-only, so all commits come from other connections
// and change PRAGMA data_version. Read it BEFORE the scan: if a commit races
// with this query, the next request discards the old results.
function nearest(msg) {
  const scan = () =>
    (isSmallDrive.get(msg.driveId).small ? smallDriveKnn : knn).all(msg.query, msg.driveId, msg.excluded, msg.k);
  if (msg.excluded !== "[]" || msg.k > MAX_CACHED_HITS) return scan();
  const current = version.get()?.data_version;
  if (!Number.isInteger(current)) return scan();
  if (current !== lastVersion) {
    recent.clear();
    lastVersion = current;
  }
  const bytes = Buffer.from(msg.query.buffer, msg.query.byteOffset, msg.query.byteLength);
  const key = JSON.stringify([msg.driveId, msg.k, bytes.toString("base64")]);
  const hit = recent.get(key);
  if (hit) return hit;
  const candidates = approximate?.(msg);
  if (msg.cancelled && Atomics.load(msg.cancelled, 0)) return [];
  const rows = candidates ?? scan();
  if (recent.size >= MAX_QUERIES) recent.delete(recent.keys().next().value);
  recent.set(key, rows);
  return rows;
}

self.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === "io-ack") {
    const run = io.get(msg.id);
    io.delete(msg.id);
    run();
    return;
  }
  if (msg.type === "open") {
    try {
      const db = new Database(msg.dbPath, { readonly: true });
      db.loadExtension(msg.extensionPath);
      db.exec("PRAGMA busy_timeout = 5000");
      // Holds one 3 MB vec0 block, so that lookups in the same block read it once.
      db.exec("PRAGMA cache_size = -8000");
      knn = db.prepare(msg.sql);
      smallDriveKnn = db.prepare(msg.smallDriveSql);
      isSmallDrive = db.prepare(msg.isSmallDriveSql);
      version = db.prepare("PRAGMA data_version");
      postMessage({ type: "ready" });
      if (msg.modulePath) {
        const notify = (status, detail) => postMessage({ type: "hnsw", status, detail });
        try {
          const cache = checkpoints(db, msg.dbPath, msg.dimensions, msg.nativeVersion);
          approximate = createHnsw(db, require(msg.modulePath), msg.dimensions, msg.minChunks, notify, cache, runIO);
        } catch (error) {
          notify("disabled", String(error));
        }
      }
    } catch (err) {
      postMessage({ type: "failed", error: String(err && err.message || err) });
    }
    return;
  }
  try {
    if (msg.cancelled && Atomics.load(msg.cancelled, 0)) return;
    const startedAt = performance.timeOrigin + performance.now();
    const rows = nearest(msg);
    postMessage({ id: msg.id, rows, startedAt, ranMs: performance.timeOrigin + performance.now() - startedAt });
  } catch (err) {
    postMessage({ id: msg.id, error: String(err && err.message || err) });
  }
};
`;

type Pending = { resolve: (rows: ChunkHit[]) => void; reject: (err: Error) => void; span: OtelSpan; sentAt: number };

interface VectorWorker {
  worker: Worker;
  url: string;
  backup?: Worker;
  io: number;
  target: () => Worker;
  pending: Map<number, Pending>;
  nextId: number;
  broken: boolean;
}

const workers = new WeakMap<Database, VectorWorker>();

/** Starts the KNN worker for `sqlite`, the connection the server opened on `dbPath`. */
export function startVectorSearchWorker(
  sqlite: Database,
  dbPath: string,
  opts: { dimensions?: number; minChunks?: number; log?: (msg: string) => void } = {}
): void {
  const log = opts.log ?? ((msg: string) => console.log(msg));
  const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
  const state: VectorWorker = {
    url, worker: new Worker(url), pending: new Map(), nextId: 1, broken: false, io: 0,
    target() {
      if (!state.io) return state.worker;
      if (!state.backup) {
        const backup = new Worker(url);
        backup.onmessage = state.worker.onmessage;
        backup.onerror = state.worker.onerror;
        (backup as Worker & { unref(): void }).unref();
        backup.postMessage({ ...open, modulePath: undefined });
        state.backup = backup;
      }
      return state.backup;
    },
  };
  const fail = (reason: string) => {
    if (state.broken) return;
    state.broken = true;
    log(`vector search worker stopped (${reason}); searches run on the main thread`);
    for (const p of state.pending.values()) p.reject(new Error(`vector search worker stopped: ${reason}`));
    state.pending.clear();
    state.worker.terminate();
    state.backup?.terminate();
    URL.revokeObjectURL(url);
  };

  state.worker.onmessage = (event: MessageEvent) => {
    if (state.broken) return;
    const msg = event.data;
    if (msg.type === "ready") return;
    if (msg.type === "io-start") {
      state.io++;
      state.worker.postMessage({ type: "io-ack", id: msg.id });
      return;
    }
    if (msg.type === "io-done") {
      state.io--;
      return;
    }
    if (msg.type === "hnsw") {
      log(`HNSW ${msg.status} (${msg.detail})`);
      return;
    }
    if (msg.type === "failed") return fail(msg.error);
    const pending = state.pending.get(msg.id);
    if (!pending) return;
    state.pending.delete(msg.id);
    if (msg.error) return pending.reject(new Error(msg.error));
    pending.span.setAttributes(workerTimes(pending.sentAt, msg));
    pending.resolve(msg.rows);
  };
  state.worker.onerror = (event: ErrorEvent) => fail(event.message || "error");
  // Do not keep the process alive for the worker alone.
  (state.worker as Worker & { unref(): void }).unref();

  let modulePath: string | undefined;
  if (process.env.AGENT_FS_VECTOR_INDEX !== "exact") {
    try {
      modulePath = Bun.resolveSync("usearch", import.meta.dir);
    } catch {
      log("USearch unavailable, using exact vector search");
    }
  }
  const open = {
    type: "open",
    modulePath,
    nativeVersion: corePackage.optionalDependencies.usearch,
    minChunks: opts.minChunks ?? 10_000,
    dbPath,
    extensionPath: sqliteVec.getLoadablePath(),
    sql: KNN_SQL,
    smallDriveSql: SMALL_DRIVE_KNN_SQL,
    isSmallDriveSql: IS_SMALL_DRIVE_SQL,
    dimensions: opts.dimensions ?? 768,
  };
  state.worker.postMessage(open);
  workers.set(sqlite, state);
}

/** The KNN step of vector search: on the worker when one runs for `sqlite`, else inline. */
export async function runKnn(sqlite: Database, params: KnnParams, signal?: AbortSignal): Promise<ChunkHit[]> {
  return withSpan("search vector", (span) => queryKnn(sqlite, params, span, signal), {
    kind: "client",
    metric: "agentfs.search.duration",
    childOnly: true,
    attributes: { "agentfs.search.kind": "vector" },
  });
}

async function queryKnn(sqlite: Database, params: KnnParams, span: OtelSpan, signal?: AbortSignal): Promise<ChunkHit[]> {
  signal?.throwIfAborted();
  const excluded = JSON.stringify(params.excludedPaths);
  const state = workers.get(sqlite);
  const inline = !state || state.broken;
  span.setAttributes({ "agentfs.search.worker": !inline });
  if (inline) {
    return Promise.resolve(
      sqlite.prepare(KNN_SQL).all(params.query, params.driveId, excluded, params.k) as ChunkHit[]
    );
  }
  const id = state.nextId++;
  return workerSearch(signal, (cancelled) => new Promise<ChunkHit[]>((resolve, reject) => {
    state.pending.set(id, { resolve, reject, span, sentAt: performance.timeOrigin + performance.now() });
    state.target().postMessage({ id, cancelled, query: params.query, driveId: params.driveId, excluded, k: params.k });
  }), () => state.pending.delete(id));
}

/** Stops the worker for `sqlite` (tests). */
export function stopVectorSearchWorker(sqlite: Database): void {
  const state = workers.get(sqlite);
  if (!state) return;
  state.broken = true;
  for (const p of state.pending.values()) p.reject(new Error("Vector worker stopped"));
  state.pending.clear();
  state.worker.terminate();
  state.backup?.terminate();
  URL.revokeObjectURL(state.url);
  workers.delete(sqlite);
}
