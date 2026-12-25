import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, schema, type DB } from "../../db/index.js";
import { createUser } from "../../identity/users.js";
import { listUserOrgs } from "../../identity/orgs.js";
import { createDrive, listDrives } from "../../identity/drives.js";
import { MockS3Client, recordQueries } from "../../test-utils.js";
import { search } from "../../ops/search.js";
import { vecSearch } from "../../ops/vec-search.js";
import type { OpContext } from "../../ops/types.js";
import type { VectorQuery } from "@/storage";
import { indexFileEmbeddings } from "../pipeline.js";
import { findVectorCandidates } from "../vector-candidates.js";
import { knnQuery, runKnn as workerKnn, startVectorSearchWorker, stopVectorSearchWorker } from "@/storage-sqlite/vector-worker.js";

const runKnn = (sqlite: Database, params: VectorQuery, signal?: AbortSignal) =>
  workerKnn(sqlite, params, async () => knnQuery(sqlite, params), signal);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function raw(db: DB): Database {
  return (db as any).$client as Database;
}

/** A file-backed database with `files` files of 3 chunks each; chunk vectors sit at distance f + i/10 from e0. */
async function setup(files: number) {
  const dir = mkdtempSync(join(tmpdir(), "agent-fs-vec-worker-"));
  dirs.push(dir);
  const path = join(dir, "agent-fs.db");
  const db = createDatabase(path);
  const { user } = await createUser(db, { email: "worker@test.local" });
  const orgId = (await listUserOrgs(db, user.id))[0].id;
  const driveId = (await listDrives(db, orgId))[0].id;
  const now = new Date();
  for (let f = 0; f < files; f++) {
    await db.insert(schema.files)
      .values({ path: `/f${f}.md`, driveId, size: 1, author: user.id, createdAt: now, modifiedAt: now, isDeleted: false, embeddingStatus: "indexed" })
      .run();
    for (let i = 0; i < 3; i++) {
      const { id } = await db
        .insert(schema.contentChunks)
        .values({ filePath: `/f${f}.md`, driveId, chunkIndex: i, content: `f${f}#${i}`, charOffset: i, tokenCount: 1 })
        .returning({ id: schema.contentChunks.id })
        .get();
      const vec = new Float32Array(768);
      vec[0] = 1;
      vec[1] = f + i / 10;
      raw(db).prepare("INSERT INTO chunk_vectors(chunk_id, embedding) VALUES (?, ?)").run(id, vec);
    }
  }
  const query = new Float32Array(768);
  query[0] = 1;
  return { db, path, driveId, query, orgId, userId: user.id };
}

/** Makes the main connection refuse KNN queries, so only the worker can answer them. */
function forbidInlineKnn(db: DB): void {
  const sqlite = raw(db);
  const prepare = sqlite.prepare.bind(sqlite);
  (sqlite as any).prepare = (sql: string) => {
    if (sql.includes("embedding MATCH")) throw new Error("KNN ran on the main thread");
    return prepare(sql);
  };
}

describe("vector search worker", () => {
  test("answers KNN on its own connection with the same results as inline", async () => {
    const { db, path, driveId, query } = await setup(20);
    const inline = await findVectorCandidates(db, driveId, query, 5);

    startVectorSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineKnn(db);
    const viaWorker = await findVectorCandidates(db, driveId, query, 5);
    stopVectorSearchWorker(raw(db));

    expect(viaWorker.map((c) => c.path)).toEqual(["/f0.md", "/f1.md", "/f2.md", "/f3.md", "/f4.md"]);
    expect(viaWorker).toEqual(inline);
  });

  test.each(["text", "image"] as const)("search and vec-search carry the PDF page and %s kind through the worker", async (kind) => {
    const { db, path, driveId, query, orgId, userId } = await setup(1);
    raw(db).prepare("UPDATE files SET path = '/report.pdf', content_type = 'application/pdf'").run();
    raw(db).prepare("UPDATE content_chunks SET file_path = '/report.pdf', page = 3 - chunk_index, kind = CASE WHEN chunk_index = 0 THEN ? ELSE 'text' END").run(kind);
    await db.search.putDocument({ path: "/report.pdf", driveId, content: "basalt lighthouse maintenance log" });
    const ctx: OpContext = {
      db, driveId, orgId, userId, s3: new MockS3Client(),
      embeddingProvider: {
        name: "test", dimensions: 768,
        async embedQuery() { return Array.from(query); },
        async embedDocuments(texts) { return texts.map(() => Array.from(query)); },
      },
    };
    const inline = await findVectorCandidates(db, driveId, query, 1);
    startVectorSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineKnn(db);
    try {
      expect(await findVectorCandidates(db, driveId, query, 1)).toEqual(inline);
      const semantic = await vecSearch(ctx, { query: "basalt" });
      expect(semantic.results[0].path).toBe("/report.pdf");
      expect(semantic.results[0].page).toBe(3);
      expect(semantic.results[0].kind).toBe(kind);
      if (kind === "image") expect(semantic.results[0].snippet).toBe("[PDF page 3]");
      const hybrid = await search(ctx, { query: "basalt" });
      expect(hybrid.results[0].page).toBe(3);
      expect(hybrid.results[0].kind).toBe(kind);
      if (kind === "image") expect(hybrid.results[0].snippet).toBe("[PDF page 3]");
      else expect(hybrid.results[0].snippet).toContain("lighthouse");
    } finally {
      stopVectorSearchWorker(raw(db));
    }
  });

  test("looks up the top 240 chunks by primary key instead of scanning the drive", async () => {
    const { db, driveId, query } = await setup(85);
    const sqlite = raw(db);
    const queries = recordQueries(db);
    expect(await findVectorCandidates(db, driveId, query, 30)).toHaveLength(30);
    const plans = queries.flatMap(({ sql, params }) =>
      (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params as SQLQueryBindings[]) as { detail: string }[]).map(r => r.detail));
    expect(plans.some(p => p.includes("SEARCH content_chunks USING INTEGER PRIMARY KEY"))).toBe(true);
  });

  test("reads chunks only until it has enough files, also when one file holds the nearest ones", async () => {
    const { db, driveId, query } = await setup(10);
    const queries = recordQueries(db);
    const paths = async () => (await findVectorCandidates(db, driveId, query, 2)).map((c) => c.path);

    // 2 files x 8 = 16 hits, read 4 at a time: 3 chunks of /f0.md, then 1 of /f1.md.
    expect(await paths()).toEqual(["/f0.md", "/f1.md"]);
    expect(queries).toHaveLength(1);

    // /f0.md takes the first 9 hits, so the second file is in the third step.
    raw(db).run("UPDATE content_chunks SET file_path = '/f0.md', chunk_index = id WHERE file_path IN ('/f1.md', '/f2.md')");
    queries.length = 0;
    expect(await paths()).toEqual(["/f0.md", "/f3.md"]);
    expect(queries).toHaveLength(3);
  });

  test("respects the query, drive, limit, exclusions and commits on repeated scans", async () => {
    const { db, path, driveId, query } = await setup(4);
    const sqlite = raw(db);
    const params = { driveId, query, k: 1, excludedPaths: [] };
    startVectorSearchWorker(sqlite, path);
    try {
      const first = await runKnn(sqlite, params);
      expect(first[0].distance).toBe(0);
      expect(await runKnn(sqlite, params)).toEqual(first);
      expect(await runKnn(sqlite, { ...params, driveId: "other" })).toEqual([]);
      expect(await runKnn(sqlite, { ...params, k: 2 })).toHaveLength(2);
      const other = query.slice();
      other[1] = 2;
      expect((await runKnn(sqlite, { ...params, query: other }))[0].chunk_id).not.toBe(first[0].chunk_id);
      const excluded = await runKnn(sqlite, { ...params, excludedPaths: ["/f0.md"] });
      expect(excluded[0].distance).toBe(1);

      // Change only the vector. Reading live metadata cannot mask a stale hit.
      sqlite.prepare("DELETE FROM chunk_vectors WHERE chunk_id = ?").run(first[0].chunk_id);
      expect((await runKnn(sqlite, params))[0].distance).toBeCloseTo(0.1);
    } finally {
      stopVectorSearchWorker(sqlite);
    }
  });

  test("shares local inference across search modes, scoped to provider, user, drive and exact text", async () => {
    const { db, driveId, orgId, userId, query } = await setup(1);
    let calls = 0;
    const provider = {
      name: "embeddinggemma", dimensions: query.length,
      async embedQuery() {
        calls++;
        if (calls === 1) return [];
        return Array.from(query);
      },
      async embedDocuments() { return []; },
    };
    const ctx = { db, driveId, orgId, userId, s3: new MockS3Client(), embeddingProvider: provider };
    const params = { query: "profile" };
    await expect(search(ctx, params)).rejects.toThrow("dimensions");
    const [hybrid, semantic] = await Promise.all([search(ctx, params), vecSearch(ctx, params)]);
    expect(hybrid.results[0].path).toBe(semantic.results[0].path);
    await search(ctx, params);
    expect(calls).toBe(2);

    await search({ ...ctx, driveId: "other" }, params);
    await search({ ...ctx, userId: "other" }, params);
    await search({ ...ctx, embeddingProvider: { ...provider } }, params);
    await search(ctx, { query: "Profile" });
    expect(calls).toBe(6);

    const remote = { ...ctx, embeddingProvider: { ...provider, name: "openai" } };
    await search(remote, params);
    await search(remote, params);
    expect(calls).toBe(8);
  });

  test("looks up the chunks of a small drive and scans for a larger one, with the same results", async () => {
    const { db, path, driveId, query, orgId } = await setup(4);
    const sqlite = raw(db);
    const small = (await createDrive(db, { orgId, name: "small" })).id;
    sqlite.run("UPDATE files SET drive_id = ? WHERE path IN ('/f1.md', '/f2.md')", [small]);
    sqlite.run("UPDATE content_chunks SET drive_id = ? WHERE file_path = '/f1.md'", [small]);
    sqlite.run("UPDATE content_chunks SET drive_id = ? WHERE file_path = '/f2.md' AND chunk_index = 0", [small]);
    // Two chunks at the same distance, also across the limit of the first case.
    sqlite.run("UPDATE chunk_vectors SET embedding = (SELECT embedding FROM chunk_vectors WHERE chunk_id = 6) WHERE chunk_id = 5");
    // Fill 2 vec0 blocks and start a third, so that a drive with up to 4 chunks is small.
    sqlite.transaction(() => {
      for (let id = 100; id < 2200; id++) sqlite.run("INSERT INTO chunk_vectors VALUES (?, ?)", [id, query]);
    })();
    // Nearest to the last chunk of the small drive, so that id order is not distance order.
    const far = query.slice();
    far[1] = 2;
    const cases = [
      { driveId: small, query: far, k: 2, excludedPaths: [] },
      { driveId: small, query: far, k: 9, excludedPaths: [] },
      { driveId: small, query: far, k: 9, excludedPaths: ["/f1.md"] },
      { driveId, query: far, k: 9, excludedPaths: [] },
    ];
    const exact = await Promise.all(cases.map((params) => runKnn(sqlite, params)));
    expect(exact.map((rows) => rows.length)).toEqual([2, 4, 1, 6]);

    // Mark the rows of the scan: equal results alone do not tell the two apart.
    const post = Worker.prototype.postMessage;
    const spy = spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, msg) {
      if (msg.type === "open") msg = { ...msg, sql: `SELECT chunk_id, -1 AS distance FROM (${msg.sql})` };
      return post.call(this, msg);
    });
    try {
      startVectorSearchWorker(sqlite, path, { log: () => {} });
      for (const i of [0, 1, 2]) expect(await runKnn(sqlite, cases[i])).toEqual(exact[i]);
      expect((await runKnn(sqlite, cases[3])).map((row) => row.distance)).toEqual(Array(6).fill(-1));
      sqlite.run("UPDATE files SET is_deleted = 1 WHERE path = '/f1.md'");
      expect(await runKnn(sqlite, cases[0])).toEqual(exact[2]);
    } finally {
      spy.mockRestore();
      stopVectorSearchWorker(sqlite);
    }
  });

  test("sees rows committed after it opened", async () => {
    const { db, path, driveId, query } = await setup(2);
    startVectorSearchWorker(raw(db), path, { log: () => {} });
    expect((await findVectorCandidates(db, driveId, query, 10)).length).toBe(2);

    await db.update(schema.files).set({ isDeleted: true }).run();
    expect(await findVectorCandidates(db, driveId, query, 10)).toEqual([]);
    stopVectorSearchWorker(raw(db));
  });

  test("falls back to the main thread when the worker cannot open the database", async () => {
    const { db, driveId, query } = await setup(3);
    const logs: string[] = [];
    startVectorSearchWorker(raw(db), "/nonexistent/dir/agent-fs.db", { log: (m) => logs.push(m) });

    // The first search may be queued before the worker reports the failure; it is rejected, not lost.
    const first = await findVectorCandidates(db, driveId, query, 3).catch((err) => err as Error);
    if (first instanceof Error) expect(first.message).toContain("vector search worker stopped");
    const second = await findVectorCandidates(db, driveId, query, 3);

    expect(second.map((c) => c.path)).toEqual(["/f0.md", "/f1.md", "/f2.md"]);
    expect(logs.join("\n")).toContain("searches run on the main thread");
    stopVectorSearchWorker(raw(db));
  });
});

describe("0.16.7 int8 index leftovers", () => {
  test("opening the database drops the table, its trigger and its meta key", async () => {
    const { db, path } = await setup(1);
    raw(db).exec(`
      CREATE VIRTUAL TABLE chunk_vectors_int8 USING vec0(chunk_id INTEGER PRIMARY KEY, drive_id TEXT PARTITION KEY, embedding int8[768]);
      CREATE TRIGGER content_chunks_int8_delete AFTER DELETE ON content_chunks BEGIN DELETE FROM chunk_vectors_int8 WHERE chunk_id = OLD.id; END;
      INSERT INTO meta(key, value) VALUES ('vec_int8_index', 'ready');
    `);
    raw(db).close();

    const reopened = raw(createDatabase(path));
    const names = (reopened.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%int8%'").all() as { name: string }[]).map((r) => r.name);
    expect(names).toEqual([]);
    expect(reopened.prepare("SELECT 1 FROM meta WHERE key = 'vec_int8_index'").get()).toBeNull();
    reopened.close();
  });
});


async function waitForGraph(logs: string[], count: number) {
  const limit = Date.now() + 3000;
  while (!logs.includes(`HNSW ready (${count})`) && Date.now() < limit) {
    if (logs.some(line => /disabled|unavailable|stopped/.test(line))) throw new Error(logs.join(", "));
    await Bun.sleep(5);
  }
  expect(logs).toContain(`HNSW ready (${count})`);
}

async function startGraph(sqlite: Database, path: string, count: number) {
  const logs: string[] = [];
  startVectorSearchWorker(sqlite, path, { minChunks: 1, log: m => logs.push(m) });
  await waitForGraph(logs, count);
  return logs;
}

function checkpointFiles(dir: string) {
  return readdirSync(dir).filter(name => !name.startsWith(".writer.lock"));
}

describe("HNSW on the vector worker", () => {
  test("restores the saved graph, replays new chunks and checks current membership", async () => {
    const { db, path, driveId, query } = await setup(10);
    const sqlite = raw(db);
    const params = { driveId, query, k: 3, excludedPaths: [] };
    const exact = await runKnn(sqlite, params);
    try {
      expect(await startGraph(sqlite, path, 30)).toContain("HNSW saved (30)");
      const dir = path + ".hnsw";
      const names = checkpointFiles(dir);
      expect(names).toHaveLength(1);
      expect(statSync(join(dir, names[0])).mode & 0o077).toBe(0);
    } finally {
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }

    const reopened = raw(createDatabase(path));
    try {
      expect(await startGraph(reopened, path, 30)).toEqual(["HNSW loaded (30)", "HNSW ready (30)"]);
      expect(await runKnn(reopened, params)).toEqual(exact);
      stopVectorSearchWorker(reopened);

      reopened.run("UPDATE files SET is_deleted=1 WHERE path='/f0.md'");
      const { lastInsertRowid: id } = reopened.run(
        "INSERT INTO content_chunks(file_path, drive_id, chunk_index, content, char_offset, token_count) VALUES ('/f9.md', ?, 3, 'new', 0, 1)",
        [driveId],
      );
      reopened.run("INSERT INTO chunk_vectors VALUES (?, ?)", [id, query]);
      const updated = await runKnn(reopened, params);
      expect(await startGraph(reopened, path, 31)).toContain("HNSW loaded (30)");
      expect((await runKnn(reopened, params))[0].chunk_id).toBe(Number(id));
      expect(await runKnn(reopened, params)).toEqual(updated);
    } finally {
      stopVectorSearchWorker(reopened);
      reopened.close();
    }
  });

  test.each(["corrupt", "missing", "format", "manifest"] as const)("rebuilds a %s checkpoint", async (failure) => {
    const { db, path, driveId, query } = await setup(10);
    const sqlite = raw(db);
    try {
      await startGraph(sqlite, path, 30);
      stopVectorSearchWorker(sqlite);
      const dir = path + ".hnsw";
      const file = join(dir, checkpointFiles(dir)[0]);
      if (failure === "corrupt") writeFileSync(file, "truncated");
      if (failure === "missing") rmSync(file);
      if (failure === "format") sqlite.run("INSERT INTO meta VALUES ('embedding_format', 'other-model')");
      if (failure === "manifest") sqlite.run("UPDATE meta SET value='invalid' WHERE key LIKE 'hnsw:%'");
      const logs = await startGraph(sqlite, path, 30);
      expect(logs).not.toContain("HNSW loaded (30)");
      expect(logs).toContain("HNSW saved (30)");
      expect((await runKnn(sqlite, { driveId, query, k: 1, excludedPaths: [] }))[0].distance).toBe(0);
    } finally {
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("routes queries to a second SQLite worker during native graph I/O", async () => {
    const { db, path, driveId, query } = await setup(5);
    const sqlite = raw(db);
    const params = { driveId, query, k: 3, excludedPaths: [] };
    const exact = await runKnn(sqlite, params);
    const paused = Promise.withResolvers<Worker>();
    const post = Worker.prototype.postMessage;
    let receiver: Worker | undefined;
    // Hold the first I/O acknowledgement. A search must go to a different
    // worker even if the primary worker would accept another message.
    const spy = spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, msg) {
      if (msg.type === "io-ack") return paused.resolve(this);
      if (msg.query) receiver = this;
      return post.call(this, msg);
    });
    try {
      startVectorSearchWorker(sqlite, path, { minChunks: 1 });
      forbidInlineKnn(db);
      const primary = await paused.promise;
      expect(await runKnn(sqlite, params)).toEqual(exact);
      expect(receiver).toBeDefined();
      expect(receiver).not.toBe(primary);
    } finally {
      spy.mockRestore();
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("reclaims interrupted saves on restart without touching active writers or unrelated files", async () => {
    const { db, path } = await setup(5);
    const sqlite = raw(db);
    const dir = path + ".hnsw";
    try {
      await startGraph(sqlite, path, 15);
      stopVectorSearchWorker(sqlite);
      const [graph] = checkpointFiles(dir);
      const tmp = () => graph + "." + crypto.randomUUID() + ".tmp";
      const names = [tmp(), tmp(), "other.tmp", graph + ".invalid.tmp"];
      for (const name of names) writeFileSync(join(dir, name), "unfinished");
      const writer = new Database(join(dir, ".writer.lock"));
      try {
        writer.exec("BEGIN IMMEDIATE");
        expect(await startGraph(sqlite, path, 15)).toContain("HNSW loaded (15)");
        stopVectorSearchWorker(sqlite);
        expect(checkpointFiles(dir).sort()).toEqual([graph, ...names].sort());
      } finally {
        writer.close();
      }
      expect(await startGraph(sqlite, path, 15)).toContain("HNSW loaded (15)");
      expect(checkpointFiles(dir).sort()).toEqual([graph, ...names.slice(2)].sort());
    } finally {
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("a manifest write failure preserves the previous checkpoint", async () => {
    const { db, path } = await setup(5);
    const sqlite = raw(db);
    try {
      await startGraph(sqlite, path, 15);
      stopVectorSearchWorker(sqlite);
      const dir = path + ".hnsw";
      const file = join(dir, checkpointFiles(dir)[0]);
      const inode = statSync(file).ino;
      sqlite.exec(`
        INSERT INTO meta VALUES ('embedding_format', 'other-model');
        CREATE TRIGGER reject_snapshot BEFORE INSERT ON meta
        BEGIN SELECT RAISE(ABORT, 'busy'); END;`);
      const logs = await startGraph(sqlite, path, 15);
      expect(logs.some(m => m.includes("save failed"))).toBe(true);
      expect(checkpointFiles(dir)).toHaveLength(1);
      expect(statSync(file).ino).toBe(inode);
    } finally {
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("a failed save leaves the graph usable", async () => {
    const { db, path, driveId, query } = await setup(5);
    const sqlite = raw(db);
    writeFileSync(path + ".hnsw", "not a directory");
    try {
      const logs = await startGraph(sqlite, path, 15);
      expect(logs.some(m => m.includes("save failed"))).toBe(true);
      expect((await runKnn(sqlite, { driveId, query, k: 1, excludedPaths: [] }))[0].distance).toBe(0);
    } finally {
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("uses HNSW when ready and scans when too few live candidates remain", async () => {
    const { db, driveId, query, path } = await setup(100);
    const sqlite = raw(db);
    const params = { driveId, query, k: 3, excludedPaths: [] };
    const exact = await runKnn(sqlite, params);
    // Mark only rows from the worker's exact SQL. Equal rankings alone cannot
    // distinguish a working graph from an unconditional scan.
    const post = Worker.prototype.postMessage;
    const spy = spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, msg) {
      if (msg.type === "open" && msg.dbPath === path) {
        msg = { ...msg, sql: `SELECT chunk_id, -1 AS distance FROM (${msg.sql})` };
      }
      return post.call(this, msg);
    });
    try {
      await startGraph(sqlite, path, 300);
      forbidInlineKnn(db);
      expect(await runKnn(sqlite, params)).toEqual(exact);
      // The 255 nearest chunks are gone: a wider graph search still finds the next ones.
      sqlite.run("UPDATE files SET is_deleted=1 WHERE CAST(substr(path, 3) AS INTEGER) < 85");
      expect((await runKnn(sqlite, params)).map(row => Math.floor(row.distance))).toEqual([85, 85, 85]);
      sqlite.run("UPDATE files SET is_deleted=1 WHERE path!='/f99.md'");
      const fallback = await runKnn(sqlite, { ...params, k: 4 });
      expect(fallback.map(row => row.distance)).toEqual([-1, -1, -1]);
    } finally {
      spy.mockRestore();
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("scans while the graph is empty and keeps the graph on", async () => {
    const { db, driveId, query, path } = await setup(10);
    const sqlite = raw(db);
    const vectors = sqlite.prepare("SELECT chunk_id, embedding FROM chunk_vectors").all() as { chunk_id: number; embedding: Uint8Array }[];
    sqlite.run("DELETE FROM chunk_vectors");
    try {
      const logs = await startGraph(sqlite, path, 0);
      const insert = sqlite.prepare("INSERT INTO chunk_vectors(chunk_id, embedding) VALUES (?, ?)");
      for (const row of vectors) insert.run(row.chunk_id, row.embedding);
      const hits = await runKnn(sqlite, { driveId, query, k: 3, excludedPaths: [] });
      expect(hits.map(row => Math.floor(row.distance))).toEqual([0, 0, 0]);
      expect(logs.filter(line => line.includes("disabled"))).toEqual([]);
    } finally {
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }
  });

  // The graph keeps its own distances, so a rewrite must never reuse a chunk id.
  test("ranks a rewritten file by its new vector", async () => {
    const { db, driveId, query, path } = await setup(10);
    const sqlite = raw(db);
    const params = { driveId, query, k: 3, excludedPaths: [] };
    const nearest = async () => (await runKnn(sqlite, params)).map(row => row.distance);
    const rewrite = (path: string, vector: number[]) => indexFileEmbeddings(db, {
      name: "test", dimensions: 768,
      embedQuery: async () => vector,
      embedDocuments: async texts => texts.map(() => vector),
    }, { path, driveId, content: "rewritten", version: null });
    try {
      await startGraph(sqlite, path, 30);
      expect((await nearest())[0]).toBe(0);
      await rewrite("/f0.md", [0, 0, 1, ...Array(765).fill(0)]);
      expect((await nearest())[0]).toBe(1);
      await rewrite("/f9.md", Array.from(query));
      expect((await nearest())[0]).toBe(0);
      const viaGraph = await nearest();
      stopVectorSearchWorker(sqlite);
      expect(viaGraph).toEqual(await nearest());
    } finally {
      stopVectorSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("ranks live vectors and catches up after writes without crossing drives", async () => {
    const { db, driveId, query, path } = await setup(100);
    const sqlite = raw(db);
    const logs: string[] = [];
    const params = { driveId, query, k: 3, excludedPaths: [] };
    const exact = await runKnn(sqlite, params);
    startVectorSearchWorker(sqlite, path, { minChunks: 1, log: m => logs.push(m) });
    try {
      // While building, answer from SQLite.
      expect(await runKnn(sqlite, params)).toEqual(exact);
      await waitForGraph(logs, 300);
      expect(logs).toContain("HNSW saved (300)");
      forbidInlineKnn(db);
      expect(await runKnn(sqlite, { ...params, k: 4 })).toHaveLength(4);
      expect(await runKnn(sqlite, { ...params, driveId: "other" })).toEqual([]);
      expect((await runKnn(sqlite, { ...params, excludedPaths: ["/f0.md"] }))[0].distance).toBe(1);
      sqlite.run("UPDATE files SET is_deleted=1 WHERE path='/f0.md'");
      expect((await runKnn(sqlite, params))[0].distance).toBe(1);
      sqlite.run("DELETE FROM chunk_vectors WHERE chunk_id=4");
      expect((await runKnn(sqlite, params))[0].distance).toBeCloseTo(1.1);
      const inserted = sqlite.transaction(() => {
        const { lastInsertRowid: id } = sqlite.run(
          "INSERT INTO content_chunks(file_path, drive_id, chunk_index, content, char_offset, token_count) VALUES ('/f99.md', ?, 3, 'new', 0, 1)",
          [driveId],
        );
        sqlite.run("INSERT INTO chunk_vectors VALUES (?, ?)", [id, query]);
        return Number(id);
      })();
      expect((await runKnn(sqlite, params))[0]).toEqual({ chunk_id: inserted, distance: 0 });
      // A fresh cache key must see the insert before or after background catch-up.
      expect((await runKnn(sqlite, { ...params, k: 2 }))[0].chunk_id).toBe(inserted);
      sqlite.run("UPDATE files SET is_deleted=1 WHERE path!='/f99.md'");
      // Fewer live rows than requested. The exact fallback still finds the distant chunks.
      expect(await runKnn(sqlite, { ...params, k: 5 })).toHaveLength(4);
      expect(logs.some(m => m.includes("disabled"))).toBe(false);
    } finally {
      stopVectorSearchWorker(sqlite);
    }
  });
});

test("cancel only the last reader of shared inference and never reuse abandoned work", async () => {
  const { db, driveId, orgId, userId, query } = await setup(2);
  const pending: Array<{ signal: AbortSignal; resolve: (value: number[]) => void }> = [];
  const ctx = {
    db, driveId, orgId, userId, s3: new MockS3Client(),
    embeddingProvider: {
      name: "embeddinggemma", dimensions: query.length,
      embedQuery(_text: string, signal?: AbortSignal) {
        return new Promise<number[]>((resolve) => pending.push({ signal: signal!, resolve }));
      },
      async embedDocuments() { return []; },
    },
  };
  const first = new AbortController();
  const second = new AbortController();
  const params = { query: "profile" };
  const hybrid = search({ ...ctx, signal: first.signal }, params);
  const semantic = vecSearch({ ...ctx, signal: second.signal }, params);
  expect(pending).toHaveLength(1);
  first.abort();
  await expect(hybrid).rejects.toMatchObject({ name: "AbortError" });
  expect(pending[0].signal.aborted).toBe(false);
  second.abort();
  await expect(semantic).rejects.toMatchObject({ name: "AbortError" });
  expect(pending[0].signal.aborted).toBe(true);
  const retry = vecSearch(ctx, params);
  expect(pending).toHaveLength(2);
  pending[0].resolve([]);
  pending[1].resolve(Array.from(query));
  expect((await retry).results).toHaveLength(2);
  expect((await vecSearch(ctx, params)).results).toHaveLength(2);
  expect(pending).toHaveLength(2);
});

test("the worker skips a queued abort before executing KNN", async () => {
  const { db, driveId, query, path } = await setup(5);
  const sqlite = raw(db);
  const params = { driveId, query, k: 3, excludedPaths: [] };
  const expected = await runKnn(sqlite, params);
  const controller = new AbortController();
  const post = Worker.prototype.postMessage;
  const replies: number[] = [];
  let release: (() => void) | undefined;
  // Hold delivery until the caller cancels. Observe replies before the parent
  // discards unknown IDs, then use the next query as a FIFO barrier.
  const spy = spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, msg) {
    if (msg.cancelled && msg.driveId === driveId) {
      this.addEventListener("message", ({ data }) => {
        if (data.rows || data.error) replies.push(data.id);
      });
      release = () => post.call(this, msg);
      return;
    }
    return post.call(this, msg);
  });
  try {
    startVectorSearchWorker(sqlite, path);
    const pending = runKnn(sqlite, params, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    release!();
    await expect(runKnn(sqlite, params, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await runKnn(sqlite, params)).toEqual(expected);
    expect(replies).toEqual([2]);
  } finally {
    spy.mockRestore();
    stopVectorSearchWorker(sqlite);
    sqlite.close();
  }
});
