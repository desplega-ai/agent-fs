import { describe, expect, test } from "bun:test";
import type { StorageDatabase } from "@/storage";
import { openSqliteDatabase } from "@/storage-sqlite";
import { createDrive } from "../../identity/drives.js";
import { dispatchOp } from "../../ops/index.js";
import { createTestContext, createTestDb, onPostgres, recordQueries } from "../../test-utils.js";
import { schema } from "../index.js";

/** Same numbers in every run. */
function randomizer(seed: number) {
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  return { next, pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)] };
}

async function bothEngines(documents: Iterable<{ path: string; content: string }>) {
  const databases = { sqlite: openSqliteDatabase(":memory:") as StorageDatabase, postgres: createTestDb() as StorageDatabase };
  for (const { path, content } of documents) {
    for (const db of Object.values(databases)) await db.search.putDocument({ driveId: "d1", path, content });
  }
  return databases;
}

const search = (db: StorageDatabase, pattern: string) => db.search.keywordSearch({ pattern, driveId: "d1" });

describe.skipIf(!onPostgres)("keyword search on Postgres against FTS5", () => {
  test("matches the same files, and refuses the same patterns with the same message", async () => {
    const { next, pick } = randomizer(1);
    const words = ("alpha beta gamma delta the and Foo-bar foo_bar café CAFÉ cafe\u0301 ΟΔΟΣ οδος йод иод 日本語 日本 한국어 naïve ế e x1 1x 42 3.14 " +
      "straße STRASSE İstanbul istanbul ﬁne ２ Ⅳ ½ \ue000pua हिन्दी a\u0332b don't can't AND OR NOT NEAR \u{1F600} 𝒳 \u{20000}").split(" ");
    const documents = Array.from({ length: 45 }, (_, i) => ({
      path: `/d${i % 7}/f${i}.md`,
      content: Array.from({ length: 1 + Math.floor(next() * 12) }, () => pick(words)).join(pick([" ", "\n", ", ", "."])),
    }));
    // Longer than one tsvector: the query has to put its parts together again.
    for (let i = 0; i < 3; i++) {
      const long = Array.from({ length: 9_000 }, (_, at) => (at % 1_700 === 100 * i ? `needle${i} rare${at}` : pick(["lorem", "ipsum", "dolor"])));
      documents.push({ path: `/big/${i}.txt`, content: long.join(" ") });
    }
    documents.push({ path: "/empty", content: "" }, { path: "/punctuation", content: "-- !! --" });
    const { sqlite, postgres } = await bothEngines(documents);

    const patterns = [
      "", "   ", '""', '"--"', '"--" alpha', 'alpha NOT "--"', '"--" OR alpha', "alpha AND", "AND alpha", "(alpha", "alpha)", "(alpha) beta", '"open',
      "foo-bar", "foo.bar", "foo_bar", "al*", "alpha **", "^alpha", '^"the and"', "^al*", "a:b", "path:alpha", "content:alpha", "CONTENT:alpha",
      "{path content}:alpha", "-path:alpha", "-{path}:alpha", "content:(alpha OR beta)", "path:(alpha OR beta)", "path:alpha OR beta", "drive_id:d1",
      "NEAR(alpha beta)", "NEAR(alpha beta, x)", "NEAR(alpha beta", "NEAR()", "alpha NEAR beta", "alpha, beta", "@", "a@b", "alpha'", "x\0y",
      "needle1 rare1700", "needle0 AND lorem", "needle0 NOT needle1", "lorem NOT needle0", '"lorem ipsum" + dolor', "rare100 rare1700",
      "(needle0 OR needle1) AND lorem", "needle0 OR needle1 AND zzz", "alpha NOT (beta NOT gamma)", '"a""b"', "alpha AND NOT beta", "{content", "{}:alpha",
      "alpha\u00a0beta", ";", "alpha + + beta", "alpha OR OR beta",
      '"NEAR"(alpha beta)', '"x y"(alpha)', 'NEAR(alpha, "3")',
      ...words,
    ];
    const term = (): string => {
      const word = pick(words);
      const quoted = next() < 0.2 ? `"${word} ${pick(words)}"` : /^[\w\x80-\u{10ffff}]+$/u.test(word) ? word : `"${word}"`;
      return (next() < 0.1 ? "^" : "") + quoted + (next() < 0.1 ? "*" : "");
    };
    const expression = (depth: number): string => {
      if (depth === 0 || next() < 0.3) return term();
      if (next() < 0.25) return `(${expression(depth - 1)})`;
      return expression(depth - 1) + pick([" ", " AND ", " OR ", " NOT ", " + "]) + expression(depth - 1);
    };
    for (let i = 0; i < 400; i++) patterns.push(expression(2));

    const outcome = (db: StorageDatabase, pattern: string) =>
      search(db, pattern).then((hits) => hits.map((hit) => hit.path).sort(), (error) => String(error.message));
    const differences: unknown[] = [];
    for (const pattern of patterns) {
      const [expected, actual] = await Promise.all([outcome(sqlite, pattern), outcome(postgres, pattern)]);
      if (!Bun.deepEquals(expected, actual)) differences.push({ pattern, expected, actual });
    }
    expect(differences).toEqual([]);
  }, 60_000);

  test("ranks mostly the same files first", async () => {
    const { next } = randomizer(2);
    // Word n is about n times rarer than word 1, as in a natural language.
    const word = () => `w${Math.floor(Math.exp(next() * Math.log(3_000)))}`;
    const documents = Array.from({ length: 1_500 }, (_, i) => ({
      path: `/${i}.md`,
      content: Array.from({ length: 20 + Math.floor(next() ** 2 * 400) }, word).join(" "),
    }));
    const { sqlite, postgres } = await bothEngines(documents);

    let shared = 0;
    let first = 0;
    let wanted = 0;
    const patterns = Array.from({ length: 60 }, (_, i) =>
      [() => `w${20 + i}`, () => `w${10 + i} w${40 + i}`, () => `w${30 + i} OR w${100 + i * 3}`, () => `w${200 + i} OR w${5 + i} OR w${60 + i}`][i % 4]()
    );
    for (const pattern of patterns) {
      const [expected, actual] = (await Promise.all([search(sqlite, pattern), search(postgres, pattern)]))
        .map((hits) => hits.slice(0, 10).map((hit) => hit.path));
      wanted += expected.length;
      shared += expected.filter((path) => actual.includes(path)).length;
      first += actual.slice(0, 3).includes(expected[0]) ? 1 : 0;
    }
    // Measured: 0.94 of FTS5's first ten, and its best hit in the first three for every pattern.
    expect(shared / wanted).toBeGreaterThan(0.9);
    expect(first / patterns.length).toBeGreaterThan(0.95);
  }, 60_000);

  test("takes the length of a split file from the parts that match", async () => {
    const db = createTestDb() as StorageDatabase;
    const words = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(" ");
    // Only the first part differs, and the word stands in the second one.
    for (const prefix of ["a", "a".repeat(50)]) {
      await db.search.putDocument({ driveId: "d1", path: `/${prefix}`, content: `${words(3_900, prefix)} ${words(500, "same")} needle` });
    }
    const hits = await search(db, "needle");
    expect(hits).toHaveLength(2);
    expect(hits[0].rank).toBe(hits[1].rank);
  }, 30_000);

  test("finds the best files of an OR without reading every file that holds a common word", async () => {
    const { next } = randomizer(4);
    const word = () => `w${Math.floor(Math.exp(next() * Math.log(3_000)))}`;
    const db = createTestDb() as StorageDatabase;
    // d1 has more than FEW_FILES, and d2 has fewer. Every 80th file needs several tsvectors.
    const documents = Array.from({ length: 2_600 }, (_, i) => {
      const words = i % 80 === 0 ? 5_000 : 20 + Math.floor(next() ** 2 * 300);
      const driveId = i % 6 === 0 ? "d2" : "d1";
      return { driveId, path: `/${driveId}/${i}.md`, content: Array.from({ length: words }, word).join(" ") };
    });
    for (let i = 0; i < documents.length; i += 8) await Promise.all(documents.slice(i, i + 8).map((document) => db.search.putDocument(document)));
    // The common words come from the statistics.
    await db.run("ANALYZE files_fts_parts");

    const queries = recordQueries(db);
    const statements = async (pattern: string, scope: { driveId: string; pathPrefix?: string } = { driveId: "d1" }) => {
      queries.length = 0;
      // The words are added up in another order, which changes the last digits.
      const hits = (await db.search.keywordSearch({ pattern, ...scope })).map((hit) => ({ ...hit, rank: hit.rank.toFixed(9) }));
      return { hits, count: queries.filter(({ sql }) => sql.includes("ts_rank")).length, first: queries.filter(({ sql }) => sql.includes("ts_rank")).at(-1)!.params.join("\n") };
    };
    let narrowed = 0;
    let widened = 0;
    for (let i = 0; i < 150; i++) {
      const words = Array.from({ length: 3 + (i % 9) }, () => (next() < 0.1 ? `"${word()} ${word()}"` : next() < 0.1 ? "nowhere" : word()));
      const fast = await statements(words.join(" OR "));
      // Parentheses on the right keep the parser from seeing one flat OR: this ranks every match.
      const full = await statements(`${words[0]} OR (${words.slice(1).join(" OR ")})`);
      expect({ words, hits: fast.hits }).toEqual({ words, hits: full.hits });
      expect(fast.hits.every(({ path }) => path.startsWith("/d1/"))).toBe(true);
      expect(full.count).toBe(1);
      if (fast.count > 1) widened++;
      if (fast.first.length < full.first.length) narrowed++;
    }
    expect(narrowed).toBeGreaterThan(20);
    expect(widened).toBeGreaterThan(20);

    // Only common words, and fewer files with the rare one than a result holds.
    const hits = await search(db, "nowhere OR w1 OR w2");
    expect(hits).toHaveLength(50);
    // Rare words, a small folder and a small drive: one read finds every match, several narrow ones take longer.
    const mixed = ["w1", "w2", "w300", "w900", "w2000"];
    for (const [words, scope] of [
      [["w2600", "w2700", "w2800", "w2900"], { driveId: "d1" }],
      [mixed, { driveId: "d1", pathPrefix: "/d1/10" }],
      [mixed, { driveId: "d2" }],
    ] as const) {
      const few = await statements(words.join(" OR "), scope);
      expect(few.hits).toEqual((await statements(`${words[0]} OR (${words.slice(1).join(" OR ")})`, scope)).hits);
      expect(few.hits.length).toBeGreaterThan(20);
      expect({ words, scope, reads: few.count }).toEqual({ words, scope, reads: 1 });
    }
  }, 60_000);
});

describe.skipIf(!onPostgres)("a document with a long gap between two words", () => {
  test("has a small index after a write, an overwrite, a move and a reindex", async () => {
    const { ctx, db } = await createTestContext();
    const words = (word: string) => Array.from({ length: 40 }, (_, i) => `${word}${i}`).join(" ");
    // The first gap is short enough to store, once. The second one is not.
    const gaps = (char: string) => `${words("alpha")} ${char.repeat(300_000)} ${words("beta")} ${char.repeat(600_000)} ${words("gamma")}`;
    const check = async (path: string) => {
      const [[parts, texts, stored]] = await db.values<[number, number, number]>(`SELECT (SELECT count(*) FROM files_fts_parts), count(*), sum(length(content)) FROM files_fts_texts`);
      expect(parts).toBeGreaterThan(60);
      expect(texts).toBeLessThan(parts);
      expect(stored).toBeLessThan(310_000);
      const search = async (pattern: string) => ((await dispatchOp(ctx, "fts", { pattern })) as { matches: { path: string; snippet: string }[] }).matches;
      expect(await search("gamma39")).toEqual([expect.objectContaining({ path, snippet: expect.stringContaining("gamma38 <b>gamma39</b>") })]);
      // The words stand on both sides of a gap, in a part whose text is not stored.
      expect(await search('"beta39 gamma0"')).toEqual([
        expect.objectContaining({ path, snippet: expect.stringMatching(/^\.\.\.beta.* beta38 <b>beta39<\/b>\.\.\.$/) }),
      ]);
    };

    await dispatchOp(ctx, "write", { path: "/gap.txt", content: gaps("\0") });
    await check("/gap.txt");
    await dispatchOp(ctx, "write", { path: "/gap.txt", content: gaps(".") });
    await check("/gap.txt");
    await dispatchOp(ctx, "mv", { from: "/gap.txt", to: "/moved.txt" });
    await check("/moved.txt");
    await db.run("DELETE FROM files_fts_docs");
    await db.run("UPDATE files SET embedding_status = 'failed'");
    // "skipped" is about the embeddings, which need a provider. The text is indexed again.
    expect(await dispatchOp(ctx, "reindex", {})).toEqual({ reindexed: 0, failed: 0, skipped: 1 });
    await check("/moved.txt");

    // The snippet comes from the stored text of the part, without a read of the document.
    await db.run("UPDATE files_fts_docs SET content = ''");
    const { matches } = await dispatchOp(ctx, "fts", { pattern: "gamma39" }) as { matches: { snippet: string }[] };
    expect(matches[0].snippet).toContain("gamma38 <b>gamma39</b>");
  }, 30_000);
});

describe.skipIf(!onPostgres)("vector search on Postgres against a full comparison", () => {
  test("finds the nearest chunks of a large drive, of a small one beside it, and past excluded files", async () => {
    const { ctx, db } = await createTestContext();
    const { next, pick } = randomizer(3);
    const near = (center: Float32Array, spread: number) => center.map((value) => value + (next() - 0.5) * spread);
    const centers = Array.from({ length: 40 }, () => near(new Float32Array(768), 1));
    const small = await createDrive(db, { orgId: ctx.orgId, name: "small" });

    // More than nearestChunks reads one by one for k = 10, so the large drive goes through the graph.
    const vectors = Array.from({ length: 2_500 }, (_, i) => ({
      chunkId: i + 1,
      driveId: i % 50 === 0 ? small.id : ctx.driveId,
      vector: near(pick(centers), 0.8),
    }));
    const now = new Date();
    for (let i = 0; i < vectors.length; i += 500) {
      const batch = vectors.slice(i, i + 500);
      await db.insert(schema.files).values(batch.map(({ chunkId, driveId }) =>
        ({ path: `/${chunkId}`, driveId, size: 1, author: ctx.userId, createdAt: now, modifiedAt: now }))).run();
      await db.insert(schema.contentChunks).values(batch.map(({ chunkId, driveId }) =>
        ({ id: chunkId, filePath: `/${chunkId}`, driveId, chunkIndex: 0, content: "", charOffset: 0, tokenCount: 1 }))).run();
      await db.search.insertVectors(batch);
    }

    const compared = (query: Float32Array, driveId: string, among: (path: string) => boolean = () => true) => vectors
      .filter((v) => v.driveId === driveId && among(`/${v.chunkId}`))
      .map((v) => ({ id: v.chunkId, distance: Math.sqrt(v.vector.reduce((sum, value, i) => sum + (value - query[i]) ** 2, 0)) }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 10)
      .map(({ id }) => id);
    const nearest = async (query: Float32Array, driveId: string, excludedPaths: string[] = []) =>
      (await db.search.nearestChunks({ query, driveId, excludedPaths, k: 10 })).map((hit) => hit.chunk_id);

    let found = 0;
    for (let i = 0; i < 20; i++) {
      const query = near(pick(centers), 0.8);
      const ids = await nearest(query, ctx.driveId);
      found += compared(query, ctx.driveId).filter((id) => ids.includes(id)).length;
      expect(await nearest(query, small.id)).toEqual(compared(query, small.id));
    }
    expect(found).toBeGreaterThanOrEqual(190);

    // The graph runs out of files before it has ten: the rest of the drive is read instead.
    const excluded = vectors.slice(8).map(({ chunkId }) => `/${chunkId}`);
    const query = near(pick(centers), 0.8);
    expect(await nearest(query, ctx.driveId, excluded)).toEqual(compared(query, ctx.driveId, (path) => !excluded.includes(path)));
  }, 60_000);
});
