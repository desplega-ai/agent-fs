// Included in the inline worker. SQLite owns the manifest, so replacing or
// restoring a database cannot silently pair it with another database's graph.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readSync, renameSync, statfsSync, unlinkSync } from "node:fs";

function checksum(path, header) {
  const hash = createHash("sha256").update(header);
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, "r");
  try {
    let n;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function checkpoints(db, dbPath, dimensions, nativeVersion) {
  const dir = dbPath + ".hnsw";
  const meta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'content_chunks'");
  const file = (drive) => dir + "/" + createHash("sha256").update(drive).digest("hex");
  // Bump when changing the native serialization or graph configuration.
  const signature = (drive) => JSON.stringify([
    "usearch-" + nativeVersion + "-l2sq-f32-24-160-800-v1", process.arch, dimensions, drive,
    meta.get("embedding_format")?.value,
  ]);

  // Use SQLite for a process-safe lock that the OS releases on a crash.
  // Never hold the application database's write lock during native I/O.
  function withWriterLock(fn) {
    const lock = new Database(dir + "/.writer.lock");
    try {
      lock.exec("PRAGMA busy_timeout = 0");
      return lock.transaction(fn).immediate();
    } finally {
      lock.close();
    }
  }

  // Snapshot names first. A writer creates its unique temp file only under
  // the lock, so a busy lock means we must leave those files alone.
  try {
    const tmp = readdirSync(dir).filter(name =>
      /^[a-f0-9]{64}\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(name));
    if (tmp.length) withWriterLock(() => {
      for (const name of tmp) {
        try { unlinkSync(dir + "/" + name); } catch {}
      }
    });
  } catch {
    // Missing directory, active writer or read-only cache. Loading can proceed.
  }

  function load(graph, index, available) {
    const raw = meta.get("hnsw:" + graph.drive)?.value;
    if (!raw) return false;
    const { header, digest } = JSON.parse(raw);
    const { format, size, cursor } = JSON.parse(header);
    if (format !== signature(graph.drive) ||
        !Number.isSafeInteger(size) || size <= 0 || size > available ||
        !Number.isSafeInteger(cursor) || cursor < size || cursor > (sequence.get()?.seq ?? 0)) {
      return false;
    }
    // A heavily rewritten drive should reclaim tombstones instead of loading
    // a graph that cannot fit its outstanding inserts.
    const live = db.prepare("SELECT count(*) AS n FROM content_chunks WHERE drive_id = ? AND id <= ?")
      .get(graph.drive, cursor).n;
    if (live > size || live < size * 0.8 || size + graph.capacity - live > available) return false;

    const path = file(graph.drive);
    if (checksum(path, header) !== digest) throw new Error("HNSW checksum mismatch");
    index.load(path);
    if (index.dimensions() !== dimensions || index.size() !== size) throw new Error("Unexpected HNSW geometry");
    graph.cursor = cursor;
    graph.size = size;
    return true;
  }

  function save(graph) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    withWriterLock(() => saveLocked(graph));
  }

  function saveLocked(graph) {
    // Leave room for SQLite writes. During replacement both files exist.
    const { bavail, bsize } = statfsSync(dir);
    const estimate = graph.size * (dimensions * 4 + 1024);
    if (bavail * bsize < estimate + 64 * 1024 * 1024) throw new Error("Insufficient checkpoint space");
    const path = file(graph.drive);
    const tmp = path + "." + randomUUID() + ".tmp";
    const header = JSON.stringify({ format: signature(graph.drive), size: graph.size, cursor: graph.cursor });
    try {
      closeSync(openSync(tmp, "wx", 0o600));
      graph.index.save(tmp);
      const digest = checksum(tmp, header);
      const writer = new Database(dbPath, { readwrite: true, create: false });
      try {
        writer.exec("PRAGMA busy_timeout = 5000");
        // Acquire the write lock before replacing the previous checkpoint.
        // A crash between rename and commit leaves a checksum mismatch,
        // which the next start detects before calling native load.
        writer.transaction(() => {
          writer.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
            .run("hnsw:" + graph.drive, JSON.stringify({ header, digest }));
          renameSync(tmp, path);
        })();
      } finally {
        writer.close();
      }
    } finally {
      try { unlinkSync(tmp); } catch {}
    }
  }

  return { load, save };
}
