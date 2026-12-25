// Loaded as text in the SQLite worker so the single-file CLI needs no sidecar.
function createHnsw(db, native, dimensions, minChunks, notify, cache, runIO) {
  const { Index, MetricKind, ScalarKind } = native;
  // SQLite can map clean pages directly instead of copying vector blobs on
  // every random candidate lookup. The connection is read-only.
  db.exec("PRAGMA mmap_size = 2147483648");
  // Bound memory across drives. 250k float32 vectors at 768 dimensions use
  // 732 MiB before graph edges and allocator overhead.
  const budget = 250_000;
  const batchSize = 32;
  const expansion = 800;
  const graphs = new Map();
  let allocated = 0;
  const latest = db.prepare("SELECT coalesce(max(id), 0) AS id FROM content_chunks");
  const tail = db.prepare("SELECT id FROM content_chunks WHERE id > ? AND +drive_id = ? ORDER BY id LIMIT ?");
  const count = db.prepare("SELECT count(*) AS n FROM content_chunks WHERE drive_id = ?");
  // Array order follows AUTOINCREMENT chunk ids. Both embedding pipelines
  // replace chunks and insert their vectors in the same transaction.
  const page = db.prepare(`
    SELECT c.id, v.embedding
    FROM content_chunks c CROSS JOIN chunk_vectors v ON v.chunk_id = c.id
    WHERE c.id > ? AND +c.drive_id = ? ORDER BY c.id LIMIT ?`);
  // Check current membership: never trust a graph entry after a delete, move
  // or rewrite. A chunk id never gets a second vector (writers delete the chunk
  // and its vector, then insert under a new id), so the graph's own distance
  // stays valid. The shadow table answers "has a vector" without reading it.
  const inDrive = `
    FROM content_chunks c
    CROSS JOIN files f ON f.drive_id = c.drive_id AND f.path = c.file_path
    CROSS JOIN chunk_vectors_rowids r ON r.rowid = c.id
    WHERE c.id IN (SELECT value FROM json_each(?))
      AND +c.drive_id = ? AND f.is_deleted = 0`;
  const live = db.prepare("SELECT c.id" + inDrive);
  // Ids the graph does not hold yet get L2 from the same extension as exact search.
  const rankTail = db.prepare(`
    SELECT c.id AS chunk_id, vec_distance_L2(
      (SELECT embedding FROM chunk_vectors WHERE chunk_id = c.id), ?) AS distance` + inDrive);

  function disable(graph, error) {
    allocated -= graph.capacity;
    graphs.set(graph.drive, null);
    notify("disabled", String(error));
  }

  // Yield between batches. Native indexing must never occupy every CPU or
  // hold a read transaction open while the server writes new embeddings.
  async function build(graph) {
    if (graphs.get(graph.drive) !== graph) return;
    try {
      const high = latest.get().id;
      const rows = page.all(graph.cursor, graph.drive, batchSize);
      if (rows.length) {
        const needed = graph.size + rows.length;
        if (needed > graph.capacity) {
          allocated += needed - graph.capacity;
          graph.capacity = needed;
          if (allocated > budget) throw new Error("HNSW vector budget reached");
        }
        const vectors = new Float32Array(rows.length * dimensions);
        const keys = new BigUint64Array(rows.length);
        for (const [i, row] of rows.entries()) {
          if (!Number.isSafeInteger(row.id) || row.embedding.byteLength !== dimensions * 4) {
            throw new Error("Invalid HNSW input");
          }
          keys[i] = BigInt(row.id);
          new Uint8Array(vectors.buffer, i * dimensions * 4, dimensions * 4).set(row.embedding);
        }
        graph.index.add(keys, vectors, 1);
        graph.size = needed;
        graph.cursor = rows.at(-1).id;
      }
      if (rows.length === batchSize) {
        setTimeout(() => build(graph), 0);
      } else {
        graph.cursor = Math.max(graph.cursor, high);
        // Avoid rewriting hundreds of MiB per edit. Replay the unsaved tail
        // from SQLite after a restart, even after an interrupted checkpoint.
        if (graph.size && (!graph.lastAttempt || graph.size - graph.lastAttempt >= 4096)) {
          graph.lastAttempt = graph.size;
          try {
            await runIO(() => cache.save(graph));
            notify("saved", graph.size);
          } catch (error) {
            notify("save failed", String(error));
          }
        }
        graph.building = false;
        if (!graph.ready) notify("ready", graph.size);
        graph.ready = true;
      }
    } catch (error) {
      disable(graph, error);
    }
  }

  async function start(drive, n) {
    if (n < minChunks || n + allocated > budget || graphs.has(drive)) return;
    const graph = { drive, capacity: n, cursor: 0, building: true, size: 0 };
    allocated += n;
    graphs.set(drive, graph);
    try {
      const fresh = () => new Index(dimensions, MetricKind.L2sq, ScalarKind.F32, 24, 160, expansion);
      graph.index = fresh();
      try {
        const loaded = await runIO(() => cache.load(graph, graph.index, budget - allocated + n));
        if (loaded) {
          allocated += Math.max(0, graph.size - n);
          graph.capacity = Math.max(n, graph.size);
          graph.lastAttempt = graph.size;
          notify("loaded", graph.size);
        }
      } catch (error) {
        notify("rebuilding", String(error));
        graph.index = fresh();
      }
      setTimeout(() => build(graph), 0);
    } catch (error) {
      disable(graph, error);
    }
  }

  // Warm the largest eligible drive before the first request. Other
  // eligible drives build on demand, within the same memory budget.
  const largest = db.prepare(`
    SELECT drive_id, count(*) AS n FROM content_chunks GROUP BY drive_id
    HAVING count(*) BETWEEN ? AND ? ORDER BY n DESC LIMIT 1`).get(minChunks, budget);
  if (largest) start(largest.drive_id, largest.n);

  const search = db.transaction((graph, msg) => {
    // Rank a small tail of new ids with the graph hits in this same snapshot.
    // Frequent writes should not force a full scan on every fresh query.
    const extra = [];
    const high = latest.get().id;
    if (high > graph.cursor) {
      const rows = tail.all(graph.cursor, msg.driveId, batchSize + 1);
      if (!rows.length) {
        graph.cursor = high;
      } else {
        if (!graph.building) {
          graph.building = true;
          setTimeout(() => build(graph), 0);
        }
        if (rows.length > batchSize) return null;
        for (const row of rows) extra.push(row.id);
      }
    }
    // usearch refuses a search for 0 results, and an error turns the graph off.
    if (!graph.size) return null;
    // Deleted and rewritten chunks stay in the graph until a rebuild and take
    // the place of live ones. The search visits `expansion` candidates for any
    // smaller k, so asking for all of them costs the graph nothing extra.
    const hits = graph.index.search(msg.query, Math.min(graph.size, Math.max(expansion, msg.k + 16)), 1);
    if (msg.cancelled && Atomics.load(msg.cancelled, 0)) return null;
    const ids = Array.from(hits.keys, Number);
    const current = new Set(live.all(JSON.stringify(ids), msg.driveId).map((row) => row.id));
    const rows = extra.length ? rankTail.all(msg.query, JSON.stringify(extra), msg.driveId) : [];
    for (const [i, id] of ids.entries()) {
      // The graph holds squared L2 as float32.
      if (current.has(id)) rows.push({ chunk_id: id, distance: Math.fround(Math.sqrt(hits.distances[i])) });
    }
    rows.sort((a, b) => a.distance - b.distance || a.chunk_id - b.chunk_id);
    return rows.length < msg.k ? null : rows.slice(0, msg.k);
  });
  return (msg) => {
    const graph = graphs.get(msg.driveId);
    if (graph === undefined) {
      start(msg.driveId, count.get(msg.driveId).n);
      return null;
    }
    if (!graph?.ready) return null;
    try {
      return search(graph, msg);
    } catch (error) {
      disable(graph, error);
      return null;
    }
  };
}
