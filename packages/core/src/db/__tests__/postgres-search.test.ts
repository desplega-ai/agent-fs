import { describe, expect, test } from "bun:test";
import type { StorageDatabase } from "@/storage";
import { openSqliteDatabase } from "@/storage-sqlite";
import { createDrive } from "../../identity/drives.js";
import { createTestContext, createTestDb, onPostgres } from "../../test-utils.js";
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
    // Measured: 0.84 of FTS5's first ten, and its best hit in the first three for 0.97 of the patterns.
    expect(shared / wanted).toBeGreaterThan(0.8);
    expect(first / patterns.length).toBeGreaterThan(0.9);
  }, 60_000);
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
