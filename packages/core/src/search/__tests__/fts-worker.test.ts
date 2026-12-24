import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../../db/index.js";
import { createUser } from "../../identity/users.js";
import { listUserOrgs } from "../../identity/orgs.js";
import { listDrives } from "../../identity/drives.js";
import { indexFile, type FtsMatch } from "../fts.js";
import { LEGACY_FTS_TABLE } from "../../db/fts-migration.js";
import {
  ftsWorkerRunning,
  runFts,
  startFtsSearchWorker,
  stopFtsSearchWorker,
} from "../fts-worker.js";
import { hasLegacyFts } from "../../db/fts-migration.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function raw(db: { $client: Database }): Database {
  return db.$client;
}

/** A file-backed database; the worker opens its own connection on `path`. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "agent-fs-fts-worker-"));
  dirs.push(dir);
  const path = join(dir, "agent-fs.db");
  const db = createDatabase(path);
  const { user } = createUser(db, { email: "fts-worker@example.test" });
  const orgId = listUserOrgs(db, user.id)[0].id;
  const driveId = listDrives(db, orgId)[0].id;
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

function indexDocs(db: Parameters<typeof indexFile>[0], driveId: string, docs = DOCS) {
  for (const [path, content] of docs) indexFile(db, { path, driveId, content });
}

describe("fts search worker", () => {
  test("answers FTS on its own connection with the same rows as inline", async () => {
    const { db, path, driveId } = setup();
    indexDocs(db, driveId);
    const inline = await runFts(db, { pattern: "brown fox OR lighthouses", driveId });

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineFts(db);
    const viaWorker = await runFts(db, { pattern: "brown fox OR lighthouses", driveId });
    stopFtsSearchWorker(raw(db));

    expect(ftsWorkerRunning(raw(db))).toBe(false);
    expect(viaWorker).toEqual(inline);
    expect(viaWorker.length).toBeGreaterThan(0);
  });

  test("pathPrefix filters the worker query the same way it filters inline", async () => {
    const { db, path, driveId } = setup();
    indexDocs(db, driveId, [
      ["/docs/one.md", "needle in the haystack"],
      ["/other/two.md", "needle in the haystack"],
    ]);
    const inline = await runFts(db, { pattern: "needle", driveId, pathPrefix: "/docs/" });

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    const viaWorker = await runFts(db, { pattern: "needle", driveId, pathPrefix: "/docs/" });
    stopFtsSearchWorker(raw(db));

    expect(inline.map((r) => r.path)).toEqual(["/docs/one.md"]);
    expect(viaWorker).toEqual(inline);
  });

  test.each(["current", "legacy"])("matches exact folder case before the %s result limit", async (layout) => {
    const { db, path, driveId } = setup();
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
        indexDocs(db, driveId, docs);
        startFtsSearchWorker(sqlite, path);
      }
      const params = { pattern: "profile", driveId };
      const all = await runFts(db, params);
      expect(all).toHaveLength(50);
      expect(all.every(r => r.path.startsWith("/docs/"))).toBe(true);
      const scoped = await runFts(db, { ...params, pathPrefix: "/Docs/" });
      expect(scoped.map(r => r.path)).toEqual(["/Docs/target.md"]);
    } finally {
      stopFtsSearchWorker(sqlite);
      sqlite.close();
    }
  });

  test("large documents are snippeted on the worker, not fetched to the main thread", async () => {
    const { db, path, driveId } = setup();
    // Past FTS_SNIPPET_MAX_BYTES, so the worker takes the plainSnippet branch.
    const big = "haystack ".repeat(12_000) + " the needle is here " + "straw ".repeat(4_000);
    indexFile(db, { path: "/big.md", driveId, content: big });
    const inline = await runFts(db, { pattern: "needle", driveId });

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineFts(db);
    const viaWorker = await runFts(db, { pattern: "needle", driveId });
    stopFtsSearchWorker(raw(db));

    expect(inline.length).toBe(1);
    expect(viaWorker).toEqual(inline);
    expect(viaWorker[0].snippet).toContain("<b>needle</b>");
  });

  test("worker and inline agree on large-doc snippets for every query shape", async () => {
    const { db, path, driveId } = setup();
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
    indexFile(db, { path: "/big.md", driveId, content: big });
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
    for (const pattern of patterns) inline.push(await runFts(db, { pattern, driveId }));

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineFts(db);
    for (const [i, pattern] of patterns.entries()) {
      const viaWorker = await runFts(db, { pattern, driveId });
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
    const { db, path, driveId } = setup();
    indexDocs(db, driveId, [["/x.md", other], ["/beta.md", "gamma alpha"]]);
    const inline = await runFts(db, { pattern, driveId });
    startFtsSearchWorker(raw(db), path, { log: () => {} });
    const viaWorker = await runFts(db, { pattern, driveId });
    stopFtsSearchWorker(raw(db));

    expect(viaWorker).toEqual(inline);
    expect(inline.find((row) => row.path === "/beta.md")?.snippet).toBe("gamma <b>alpha</b>");
  });

  test("the main thread keeps answering while a slow FTS query runs", async () => {
    const { db, path, driveId } = setup();
    // A corpus large enough that the MATCH scan and the 50 snippet() calls take
    // real time on the worker, which is what the main thread is freed from.
    const docs: string[][] = [];
    for (let i = 0; i < 400; i++) {
      docs.push([`/doc${i}.md`, `page ${i} ` + "shared token ".repeat(600) + `end ${i}`]);
    }
    indexDocs(db, driveId, docs);

    const inline = await runFts(db, { pattern: "shared", driveId });
    expect(inline.length).toBe(50);

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    forbidInlineFts(db);

    let answeredWhilePending = false;
    let servedMs = -1;
    const started = performance.now();
    const slow = runFts(db, { pattern: "shared", driveId });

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
    const { db, path, driveId } = setup();
    startFtsSearchWorker(raw(db), path, { log: () => {} });

    indexDocs(db, driveId, [["/late.md", "committed after the worker opened"]]);
    expect((await runFts(db, { pattern: "committed", driveId })).map((r) => r.path)).toEqual([
      "/late.md",
    ]);
    stopFtsSearchWorker(raw(db));
  });

  test("ranking and snippets read one snapshot while files are reindexed", async () => {
    const { db, path, driveId } = setup();
    // Reindexing deletes and re-inserts the doc row, so every pass gives the
    // 50 matches new rowids. A snippet read outside the ranking's snapshot
    // looks up a rowid that is gone and comes back empty.
    const docs = Array.from({ length: 50 }, (_, i) => [`/r${i}.md`, "reindex target words"]);
    indexDocs(db, driveId, docs);
    startFtsSearchWorker(raw(db), path, { log: () => {} });

    // The parentheses keep the snippet lookup per row (see NESTED_PATTERN).
    let empty = 0;
    for (let round = 0; round < 20; round++) {
      let done = false;
      const search = runFts(db, { pattern: "(target)", driveId }).finally(() => {
        done = true;
      });
      while (!done) {
        indexDocs(db, driveId, docs);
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
    const { db, driveId } = setup();
    indexDocs(db, driveId);
    const logs: string[] = [];
    startFtsSearchWorker(raw(db), "/nonexistent/dir/agent-fs.db", { log: (m) => logs.push(m) });

    // Queued before the worker reports the failure: it re-runs inline, not rejected.
    const first = await runFts(db, { pattern: "brown", driveId });
    expect(first.map((r) => r.path)).toEqual(["/a.md"]);
    const second = await runFts(db, { pattern: "brown", driveId });

    expect(second.map((r) => r.path)).toEqual(["/a.md"]);
    expect(logs.join("\n")).toContain("searches run on the main thread");
    stopFtsSearchWorker(raw(db));
  });

  test("a search queued when the worker is stopped re-runs inline instead of hanging", async () => {
    const { db, path, driveId } = setup();
    indexDocs(db, driveId);
    startFtsSearchWorker(raw(db), path, { log: () => {} });
    const queued = runFts(db, { pattern: "brown", driveId });
    stopFtsSearchWorker(raw(db));
    expect((await queued).map((r) => r.path)).toEqual(["/a.md"]);
  });

  test("stays inline while the legacy FTS table is present", async () => {
    const { db, path, driveId } = setup();
    indexDocs(db, driveId);
    // The rename path: the worker would answer only half of the merge.
    raw(db).exec(
      `CREATE VIRTUAL TABLE ${LEGACY_FTS_TABLE} USING fts5(content, drive_id UNINDEXED, path UNINDEXED)`
    );
    expect(hasLegacyFts(raw(db))).toBe(true);

    startFtsSearchWorker(raw(db), path, { log: () => {} });
    expect(ftsWorkerRunning(raw(db))).toBe(false);

    const merged = await runFts(db, { pattern: "brown", driveId });
    expect(merged.map((r) => r.path)).toEqual(["/a.md"]);
  });
});

describe("ranking without common terms", () => {
  // Every document has another length, so no two ranks are close.
  const straw = (i: number) => "straw ".repeat(i);
  const pattern = '"the" OR "needle"';

  /** The rows of the full pattern, and those of the worker. */
  async function both(docs: [path: string, content: string][], patterns: string[]): Promise<[FtsMatch[], FtsMatch[]][]> {
    const { db, path, driveId } = setup();
    indexDocs(db, driveId, docs);
    const inline: FtsMatch[][] = [];
    for (const pattern of patterns) inline.push(await runFts(db, { pattern, driveId }));
    startFtsSearchWorker(raw(db), path, { log: () => {} });
    const viaWorker: FtsMatch[][] = [];
    for (const pattern of patterns) viaWorker.push(await runFts(db, { pattern, driveId }));
    stopFtsSearchWorker(raw(db));
    return inline.map((rows, i) => [rows, viaWorker[i]]);
  }
  const shown = (rows: FtsMatch[]) => rows.map((r) => [r.path, r.snippet]);

  test("skips a term found in most documents and keeps the order and the highlights", async () => {
    const [[inline, viaWorker]] = await both(
      Array.from({ length: 200 }, (_, i) => [`/d${i}.md`, `the ${i % 3 ? "" : "needle "}${straw(i)}`]), [pattern]);
    expect(viaWorker).toHaveLength(50);
    expect(shown(viaWorker)).toEqual(shown(inline));
    expect(viaWorker[0].snippet).toContain("<b>the</b>");
    // The dropped term carried only the bm25 floor, so the rank moves by less than 1e-5 and not by zero.
    expect(viaWorker[0].rank).not.toBe(inline[0].rank);
    expect(Math.abs(viaWorker[0].rank - inline[0].rank)).toBeLessThan(1e-5);
  });

  test("lets a common term decide between documents that rank the same without it", async () => {
    // Records with the same fields: "invoice" is in 60% of them, "open" in 30%.
    const docs = Array.from({ length: 400 }, (_, i): [string, string] => [
      `/r${i}.md`, `type: ${i % 5 < 3 ? "invoice" : "ticket"}\nstatus: ${i % 10 < 2 || i % 10 === 4 ? "open" : "closed"}\namount: ${1000 + i}\n`,
    ]);
    const open = docs.filter(([, text]) => /invoice[^]*open/.test(text)).map(([path]) => path);
    for (const [inline, viaWorker] of await both(docs, ['"open" OR "invoice"', '"invoice" OR "status" OR "open"'])) {
      expect(viaWorker).toEqual(inline);
      expect(open).toContain(viaWorker[9].path);
    }
  });

  test("lets a common term decide which of two near ranks is inside the limit", async () => {
    // 49 clear ranks, then two long documents. One word more ranks /tie2.md 1e-6 lower, and "the" 2e-6 higher.
    const docs = Array.from({ length: 120 }, (_, i): [string, string] => [`/d${i}.md`, (i < 49 ? "needle " : "the ") + straw(i)]);
    docs.push(["/tie1.md", `needle ${straw(20000)}`], ["/tie2.md", `needle ${"the ".repeat(1000)}${straw(19001)}`]);
    const [[inline, viaWorker]] = await both(docs, [pattern]);
    expect(inline[49].path).toBe("/tie2.md");
    expect(viaWorker).toEqual(inline);
  });

  test("ranks by a term again as soon as an import makes it rare", async () => {
    const { db, path, driveId } = setup();
    indexDocs(db, driveId, Array.from({ length: 120 }, (_, i) => [`/old${i}.md`, i % 2 ? "notes" : "needle needle"]));
    startFtsSearchWorker(raw(db), path, { log: () => {} });
    const pattern = '"needle" OR "report"';
    await runFts(db, { pattern, driveId });
    // "report" alone fills the 50 results, so a stale count of either kind would lose every "needle".
    indexDocs(db, driveId, Array.from({ length: 200 }, (_, i) => [`/new${i}.md`, i < 55 ? `weekly report with more words ${straw(i)}` : "weekly"]));
    const viaWorker = await runFts(db, { pattern, driveId });
    stopFtsSearchWorker(raw(db));
    expect(viaWorker.filter((r) => r.path.startsWith("/old"))).toHaveLength(50);
    expect(viaWorker).toEqual(await runFts(db, { pattern, driveId }));
  });

  test("drops a term from half of the documents up, where bm25 floors its weight", async () => {
    for (const [holders, dropped] of [[100, true], [99, false]] as const) {
      const [[inline, viaWorker]] = await both(
        Array.from({ length: 200 }, (_, i) => [`/d${i}.md`, `${i < holders ? "the " : ""}${i % 3 ? "" : "needle "}${straw(i)}`]), [pattern]);
      expect(shown(viaWorker)).toEqual(shown(inline));
      expect(viaWorker[0].rank === inline[0].rank).toBe(!dropped);
    }
  });

  test("answers like inline when it cannot rank without them", async () => {
    // Only 2 documents hold "needle": the other 48 rows hold "the" alone.
    const docs = Array.from({ length: 80 }, (_, i): [string, string] => [`/d${i}.md`, `the ${straw(i % 7)}${i < 2 ? "needle" : ""}`]);
    const patterns = [pattern, '"the" OR "the"', '"the straw" OR "nothing"', '"the" AND "needle"', '"the OR needle" OR "the"', '"?" OR "the"'];
    for (const [i, [inline, viaWorker]] of (await both(docs, patterns)).entries()) expect(viaWorker, patterns[i]).toEqual(inline);
  });
});
