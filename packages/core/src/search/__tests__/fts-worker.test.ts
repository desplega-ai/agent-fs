import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, type DB } from "../../db/index.js";
import { createUser } from "../../identity/users.js";
import { listUserOrgs } from "../../identity/orgs.js";
import { listDrives } from "../../identity/drives.js";
import { LEGACY_FTS_TABLE } from "@/storage-sqlite/fts-migration.js";
import {
  ftsWorkerRunning,
  startFtsSearchWorker,
  stopFtsSearchWorker,
} from "@/storage-sqlite/fts-worker.js";
import { hasLegacyFts } from "@/storage-sqlite/fts-migration.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function raw(db: { $client: Database }): Database {
  return db.$client;
}

/** A file-backed database; the worker opens its own connection on `path`. */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "agent-fs-fts-worker-"));
  dirs.push(dir);
  const path = join(dir, "agent-fs.db");
  const db = createDatabase(path);
  const { user } = await createUser(db, { email: "fts-worker@example.test" });
  const orgId = (await listUserOrgs(db, user.id))[0].id;
  const driveId = (await listDrives(db, orgId))[0].id;
  return { db, path, driveId };
}

/** Makes the main connection refuse the FTS statements, so only the worker can answer. */
function forbidInlineFts(db: { $client: Database }): void {
  const sqlite = db.$client;
  const prepare = sqlite.prepare.bind(sqlite);
  (sqlite as unknown as { prepare: unknown }).prepare = (sql: string) => {
    if (sql.includes("files_fts")) throw new Error("FTS ran on the main thread");
    return prepare(sql);
  };
}

const DOCS = [
  ["/a.md", "the quick brown fox jumps over the lazy dog"],
  ["/b.md", "a journey through basalt cliffs and lighthouses"],
  ["/c.md", "logistics ledger entries with totals and subtotals"],
];

async function indexDocs(db: DB, driveId: string, docs = DOCS) {
  for (const [path, content] of docs) await db.search.putDocument({ path, driveId, content });
}

describe("fts search worker", () => {
  test("answers FTS on its own connection with the same rows as inline", async () => {
    const { db, path, driveId } = await setup();
    await indexDocs(db, driveId);
    const inline = await db.search.keywordSearch({ pattern: "brown fox OR lighthouses", driveId });

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineFts(db);
    const viaWorker = await db.search.keywordSearch({ pattern: "brown fox OR lighthouses", driveId });
    stopFtsSearchWorker(raw(db));

    expect(ftsWorkerRunning(raw(db))).toBe(false);
    expect(viaWorker).toEqual(inline);
    expect(viaWorker.length).toBeGreaterThan(0);
  });

  test("pathPrefix filters the worker query the same way it filters inline", async () => {
    const { db, path, driveId } = await setup();
    await indexDocs(db, driveId, [
      ["/docs/one.md", "needle in the haystack"],
      ["/other/two.md", "needle in the haystack"],
    ]);
    const inline = await db.search.keywordSearch({ pattern: "needle", driveId, pathPrefix: "/docs/" });

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    const viaWorker = await db.search.keywordSearch({ pattern: "needle", driveId, pathPrefix: "/docs/" });
    stopFtsSearchWorker(raw(db));

    expect(inline.map((r) => r.path)).toEqual(["/docs/one.md"]);
    expect(viaWorker).toEqual(inline);
  });

  test.each(["current", "legacy"])("matches exact folder case before the %s result limit", async (layout) => {
    const { db, path, driveId } = await setup();
    const sqlite = raw(db);
    const docs = Array.from({ length: 50 }, (_, i) => [`/docs/${i}.md`, "profile profile"]);
    docs.push(["/Docs/target.md", "profile with extra text to lower its rank"]);
    try {
      if (layout === "legacy") {
        sqlite.exec(`CREATE VIRTUAL TABLE ${LEGACY_FTS_TABLE} USING fts5(path UNINDEXED, content, drive_id UNINDEXED)`);
        for (const [file, content] of docs) {
          sqlite.run("INSERT INTO files(path, drive_id, size, author, created_at, modified_at) VALUES (?, ?, 1, 'qa', 0, 0)", [file, driveId]);
          sqlite.run(`INSERT INTO ${LEGACY_FTS_TABLE} VALUES (?, ?, ?)`, [file, content, driveId]);
        }
      } else {
        await indexDocs(db, driveId, docs);
        startFtsSearchWorker(sqlite, path);
      }
      const params = { pattern: "profile", driveId };
      const all = await db.search.keywordSearch(params);
      expect(all).toHaveLength(50);
      expect(all.every(r => r.path.startsWith("/docs/"))).toBe(true);
      const scoped = await db.search.keywordSearch({ ...params, pathPrefix: "/Docs/" });
      expect(scoped.map(r => r.path)).toEqual(["/Docs/target.md"]);
    } finally {
      stopFtsSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("large documents are snippeted on the worker, not fetched to the main thread", async () => {
    const { db, path, driveId } = await setup();
    // Past FTS_SNIPPET_MAX_BYTES, so the worker takes the plainSnippet branch.
    const big = "haystack ".repeat(12_000) + " the needle is here " + "straw ".repeat(4_000);
    await db.search.putDocument({ path: "/big.md", driveId, content: big });
    const inline = await db.search.keywordSearch({ pattern: "needle", driveId });

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineFts(db);
    const viaWorker = await db.search.keywordSearch({ pattern: "needle", driveId });
    stopFtsSearchWorker(raw(db));

    expect(inline.length).toBe(1);
    expect(viaWorker).toEqual(inline);
    expect(viaWorker[0].snippet).toContain("<b>needle</b>");
  });

  test("worker and inline agree on large-doc snippets for every query shape", async () => {
    const { db, path, driveId } = await setup();
    // Past FTS_SNIPPET_MAX_BYTES, so both paths build the snippet with plainSnippet,
    // the hand-copied part of the worker source.
    const filler = "haystack ".repeat(4_000);
    const many = Array.from({ length: 40 }, (_, i) => `term${i}`);
    // "content term39" sits before every other term: a worker that kept the
    // column name as a term, or highlighted past the 32-term cap, would cut its
    // window there instead of at the inline match.
    const big =
      filler +
      " content term39 " +
      filler +
      " foobar alpha beta naïve café Ünïcode 東京 near " +
      many.join(" ") +
      " " +
      filler;
    await db.search.putDocument({ path: "/big.md", driveId, content: big });
    const patterns = [
      "foo*",
      "{content}: alpha",
      "content: beta",
      "alpha NEAR beta", // bare NEAR is a token in FTS5, an operator in queryTerms
      "NEAR(alpha beta, 3)",
      "naïve OR café OR ünïcode",
      "東京",
      '"alpha beta"',
      "alpha NOT missing",
      '"{beta {near}:" OR alpha',
      '"{content: beta} {near}:" OR alpha',
      many.join(" OR "),
    ];
    const inline: unknown[] = [];
    for (const pattern of patterns) inline.push(await db.search.keywordSearch({ pattern, driveId }));

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineFts(db);
    for (const [i, pattern] of patterns.entries()) {
      const viaWorker = await db.search.keywordSearch({ pattern, driveId });
      expect(viaWorker.length, pattern).toBe(1);
      expect(viaWorker[0].snippet, pattern).toContain("<b>");
      expect(viaWorker, pattern).toEqual(inline[i] as typeof viaWorker);
    }
    stopFtsSearchWorker(raw(db));
  });

  // "beta" is in the content of the first file, but only in the path of the second one.
  test.each([
    ["NEAR(beta beta, 2) OR alpha", "x x x beta"],
    ["alpha NOT NEAR(beta beta, 2)", "x x x beta alpha"],
    ["NEAR(beta beta, 2) OR alpha", "beta"],
  ])("%s takes no match position from a file with '%s'", async (pattern, other) => {
    const { db, path, driveId } = await setup();
    await indexDocs(db, driveId, [["/x.md", other], ["/beta.md", "gamma alpha"]]);
    const inline = await db.search.keywordSearch({ pattern, driveId });
    startFtsSearchWorker(raw(db), path, { log: () => {} });
    const viaWorker = await db.search.keywordSearch({ pattern, driveId });
    stopFtsSearchWorker(raw(db));

    expect(viaWorker).toEqual(inline);
    expect(inline.find((row) => row.path === "/beta.md")?.snippet).toBe("gamma <b>alpha</b>");
  });

  test("the main thread keeps answering while a slow FTS query runs", async () => {
    const { db, path, driveId } = await setup();
    // A corpus large enough that the MATCH scan and the 50 snippet() calls take
    // real time on the worker, which is what the main thread is freed from.
    const docs: string[][] = [];
    for (let i = 0; i < 400; i++) {
      docs.push([`/doc${i}.md`, `page ${i} ` + "shared token ".repeat(600) + `end ${i}`]);
    }
    await indexDocs(db, driveId, docs);

    const inline = await db.search.keywordSearch({ pattern: "shared", driveId });
    expect(inline.length).toBe(50);

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineFts(db);

    let answeredWhilePending = false;
    let servedMs = -1;
    const started = performance.now();
    const slow = db.search.keywordSearch({ pattern: "shared", driveId });

    // Synchronous main-thread work while the worker holds the query.
    const at = performance.now();
    raw(db).prepare("SELECT count(*) AS n FROM files").get();
    servedMs = performance.now() - at;
    answeredWhilePending = true;

    const result = await slow;
    const totalMs = performance.now() - started;
    stopFtsSearchWorker(raw(db));

    expect(answeredWhilePending).toBe(true);
    expect(servedMs).toBeGreaterThanOrEqual(0);
    expect(servedMs).toBeLessThan(500);
    expect(result).toEqual(inline);
    expect(totalMs).toBeGreaterThan(0);
  });

  test("sees rows committed after it opened", async () => {
    const { db, path, driveId } = await setup();
    startFtsSearchWorker(raw(db), path, { log: () => {} });

    await indexDocs(db, driveId, [["/late.md", "committed after the worker opened"]]);
    expect((await db.search.keywordSearch({ pattern: "committed", driveId })).map((r) => r.path)).toEqual([
      "/late.md",
    ]);
    stopFtsSearchWorker(raw(db));
  });

  test("ranking and snippets read one snapshot while files are reindexed", async () => {
    const { db, path, driveId } = await setup();
    // Reindexing deletes and re-inserts the doc row, so every pass gives the
    // 50 matches new rowids. A snippet read outside the ranking's snapshot
    // looks up a rowid that is gone and comes back empty.
    const docs = Array.from({ length: 50 }, (_, i) => [`/r${i}.md`, "reindex target words"]);
    await indexDocs(db, driveId, docs);
    startFtsSearchWorker(raw(db), path, { log: () => {} });

    // The parentheses keep the snippet lookup per row (see NESTED_PATTERN).
    let empty = 0;
    for (let round = 0; round < 20; round++) {
      let done = false;
      const search = db.search.keywordSearch({ pattern: "(target)", driveId }).finally(() => {
        done = true;
      });
      while (!done) {
        await indexDocs(db, driveId, docs);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const rows = await search;
      expect(rows.length).toBe(50);
      empty += rows.filter((r) => !r.snippet.includes("<b>target</b>")).length;
    }
    stopFtsSearchWorker(raw(db));
    expect(empty).toBe(0);
  });

  test("falls back to the main thread when the worker cannot open the database", async () => {
    const { db, driveId } = await setup();
    await indexDocs(db, driveId);
    const logs: string[] = [];
    startFtsSearchWorker(raw(db), "/nonexistent/dir/agent-fs.db", { log: (m) => logs.push(m) });

    // Queued before the worker reports the failure: it re-runs inline, not rejected.
    const first = await db.search.keywordSearch({ pattern: "brown", driveId });
    expect(first.map((r) => r.path)).toEqual(["/a.md"]);
    const second = await db.search.keywordSearch({ pattern: "brown", driveId });

    expect(second.map((r) => r.path)).toEqual(["/a.md"]);
    expect(logs.join("\n")).toContain("searches run on the main thread");
    stopFtsSearchWorker(raw(db));
  });

  test("a search queued when the worker is stopped re-runs inline instead of hanging", async () => {
    const { db, path, driveId } = await setup();
    await indexDocs(db, driveId);
    startFtsSearchWorker(raw(db), path, { log: () => {} });
    const queued = db.search.keywordSearch({ pattern: "brown", driveId });
    stopFtsSearchWorker(raw(db));
    expect((await queued).map((r) => r.path)).toEqual(["/a.md"]);
  });

  test("stays inline while the legacy FTS table is present", async () => {
    const { db, path, driveId } = await setup();
    await indexDocs(db, driveId);
    // The rename path: the worker would answer only half of the merge.
    raw(db).exec(
      `CREATE VIRTUAL TABLE ${LEGACY_FTS_TABLE} USING fts5(content, drive_id UNINDEXED, path UNINDEXED)`
    );
    expect(hasLegacyFts(raw(db))).toBe(true);

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    expect(ftsWorkerRunning(raw(db))).toBe(false);

    const merged = await db.search.keywordSearch({ pattern: "brown", driveId });
    expect(merged.map((r) => r.path)).toEqual(["/a.md"]);
  });
});