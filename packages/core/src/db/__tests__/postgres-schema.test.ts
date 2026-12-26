import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { holdServerLock, openPostgresDatabase } from "@/storage-postgres";
import { openSqliteDatabase } from "@/storage-sqlite";
import { createTestDb, onPostgres } from "../../test-utils.js";
import type { DB } from "../index.js";

/** Tables that belong to one engine's search index or schema version. */
const OWN_TABLES = /^(files_fts.*|chunk_vectors.*|sqlite_.*|agent_fs_schema)$/;

/** On Postgres alone: SQLite scans these small tables instead. */
const OWN_INDEXES = ["idx_drive_members_user"];

interface Shape {
  /** "table.column" to type, nullability and default. */
  columns: Record<string, string>;
  /** Primary keys and unique indexes: "table(a, b)". */
  unique: string[];
  indexes: string[];
}

describe.skipIf(!onPostgres)("the Postgres schema", () => {
  test("has the tables, columns, keys and indexes of the SQLite schema", async () => {
    const [sqlite, postgres] = await Promise.all([sqliteShape(openSqliteDatabase(":memory:")), postgresShape(createTestDb())]);
    expect(postgres.columns).toEqual(sqlite.columns);
    expect(postgres.unique).toEqual(sqlite.unique);
    expect(postgres.indexes.filter((name) => !OWN_INDEXES.includes(name))).toEqual(sqlite.indexes);
  });

  test("is created once when several processes start together", async () => {
    await withEmptyDatabase(async (url) => {
      const opened = await Promise.all(Array.from({ length: 4 }, () => openPostgresDatabase(url)));
      expect(await opened[0].all("SELECT version FROM agent_fs_schema")).toHaveLength(1);
      await Promise.all(opened.map((db) => db.close()));
    });
  }, 30_000);

  test("rebuilds the vector index that the first release made, and keeps the vectors", async () => {
    await withEmptyDatabase(async (url) => {
      const old = await openPostgresDatabase(url);
      const current = await vectorIndex(old);
      await backToVersion2(old);
      await old.run("DROP INDEX chunk_vectors_embedding_idx");
      await old.run("CREATE INDEX chunk_vectors_embedding_idx ON chunk_vectors USING hnsw (embedding vector_l2_ops)");
      await old.run("UPDATE agent_fs_schema SET version = 1");
      await old.run("INSERT INTO chunk_vectors SELECT n, 'd1', array_fill(n, ARRAY[768])::vector FROM generate_series(1, 300) n");
      expect(await vectorIndex(old)).not.toEqual(current);
      await old.close();

      const upgraded = await openPostgresDatabase(url);
      expect(current).toContain("m='24', ef_construction='160'");
      expect(await vectorIndex(upgraded)).toBe(current);
      expect(await upgraded.values("SELECT chunk_id FROM chunk_vectors ORDER BY embedding <-> array_fill(7, ARRAY[768])::vector LIMIT 3")).toContainEqual([7]);
      expect(await upgraded.$count(sql.raw("chunk_vectors"))).toBe(300);
      await upgraded.close();
    });
  }, 30_000);

  test("cuts the text of every part out of the documents that an older release split", async () => {
    await withEmptyDatabase(async (url) => {
      const old = await openPostgresDatabase(url);
      // Characters of one to four bytes, and enough of them for several cuts.
      const long = Array.from({ length: 60_000 }, (_, i) => `${["a", "é", "日", "\u{1D4B3}"][i % 4]}${i}`).join(" ");
      const numbers = (count: number) => Array.from({ length: count }, (_, i) => 10_000 + i).join(" ");
      const documents = {
        // Two parts each. The second one repeats 50,000 characters of the first, then one more.
        "/repeats": `${numbers(3_990)}${".".repeat(49_810)}${numbers(100)}`,
        "/repeats-more": `${numbers(3_990)}${".".repeat(49_811)}${numbers(100)}`,
        // The second part has 500,000 characters, then one more.
        "/size": `${numbers(100)}${".".repeat(499_808)}1`,
        "/size-more": `${numbers(100)}${".".repeat(499_809)}1`,
        "/gaps": `${long} ${"-".repeat(300_000)} ${long} ${"\u{1F600}".repeat(600_000)} ${long}`,
        "/long": long, "/longer": `${long} -- ${long.toUpperCase()}`, "/short": "one part",
      };
      for (const [path, content] of Object.entries(documents)) await old.search.putDocument({ driveId: "d1", path, content });
      const texts = (db: DB) => db.values<[string, number, string]>("SELECT path, part, t.content FROM files_fts_texts t JOIN files_fts_docs ON id = doc_id ORDER BY path, part");
      const written = await texts(old);
      expect(new Set(written.map(([path]) => path))).toEqual(new Set(["/gaps", "/long", "/longer", "/repeats", "/repeats-more", "/size", "/size-more"]));
      const stored = (path: string) => written.filter((row) => row[0] === path).map(([, part]) => part);
      expect(["/repeats", "/repeats-more", "/size", "/size-more"].map(stored)).toEqual([[0, 1], [0], [0, 1], [0]]);
      expect(written.every(([path, , text]) => documents[path as "/long"].includes(text))).toBe(true);
      expect(written.filter(([, , text]) => text.includes("-".repeat(1_000)))).toHaveLength(1);
      expect(written.some(([, , text]) => text.includes("\u{1F600}"))).toBe(false);
      await backToVersion2(old);
      await old.close();

      const upgraded = await openPostgresDatabase(url);
      expect(Bun.deepEquals(await texts(upgraded), written)).toBe(true);
      const [hit] = await upgraded.search.keywordSearch({ driveId: "d1", pattern: "日59998", pathPrefix: "/long" });
      expect(hit).toMatchObject({ path: "/long", snippet: expect.stringContaining("é59997 <b>日59998</b> \u{1D4B3}59999") });
      await upgraded.search.deleteDocument({ driveId: "d1", path: "/long" });
      expect((await texts(upgraded)).some(([path]) => path === "/long")).toBe(false);
      await upgraded.close();
    });
  }, 30_000);

  test("refuses a database that a newer release upgraded", async () => {
    await withEmptyDatabase(async (url) => {
      const db = await openPostgresDatabase(url);
      await db.run("UPDATE agent_fs_schema SET version = version + 1");
      await db.close();
      await expect(openPostgresDatabase(url)).rejects.toThrow("created by a newer agent-fs");
    });
  }, 30_000);
});

describe.skipIf(!onPostgres)("the server lock", () => {
  test("lets one server at a time use a database, and the next one after it stopped", async () => {
    await withEmptyDatabase(async (url) => {
      const lost = () => { throw new Error("lost the lock"); };
      const first = await holdServerLock(url, lost, 0);
      await expect(holdServerLock(url, lost, 0)).rejects.toThrow("Another agent-fs server is using this Postgres database");
      const waiting = holdServerLock(url, lost, 10_000);
      await Bun.sleep(100);
      await first.release();
      await (await waiting).release();
    });
  }, 30_000);
});

const backToVersion2 = async (db: DB) => {
  await db.run("DROP TABLE files_fts_texts");
  await db.run("UPDATE agent_fs_schema SET version = 2");
};

const vectorIndex = async (db: DB) => (await db.values<[string]>("SELECT pg_get_indexdef('chunk_vectors_embedding_idx'::regclass)"))[0][0];

async function withEmptyDatabase(run: (url: string) => Promise<void>): Promise<void> {
  const server = process.env.AGENT_FS_TEST_POSTGRES_URL!;
  const name = `afs_test_empty_${crypto.randomUUID().slice(0, 8)}`;
  const admin = new SQL(server, { max: 1 });
  await admin`CREATE DATABASE ${admin(name)}`;
  try {
    await run(Object.assign(new URL(server), { pathname: `/${name}` }).href);
  } finally {
    await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
    await admin.close();
  }
}

const describeColumn = (type: string, required: boolean, fallback: string | null) =>
  `${/int/i.test(type) ? "integer" : type.toLowerCase()}${required ? " not null" : ""}${fallback === null ? "" : ` default ${fallback.replace(/::\w+$/, "")}`}`;

async function sqliteShape(db: DB): Promise<Shape> {
  const shape: Shape = { columns: {}, unique: [], indexes: [] };
  const tables = await db.values<[string]>("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' ORDER BY name");
  for (const [table] of tables.filter(([name]) => !OWN_TABLES.test(name))) {
    const columns = await db.values<[string, string, number, string | null, number]>(
      `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY name`
    );
    for (const [name, type, required, fallback, pk] of columns) {
      shape.columns[`${table}.${name}`] = describeColumn(type, required === 1 || pk > 0, fallback);
    }
    const key = columns.filter(([, , , , pk]) => pk > 0).sort((a, b) => a[4] - b[4]).map(([name]) => name);
    if (key.length > 0) shape.unique.push(`${table}(${key.join(", ")})`);
    const indexes = await db.values<[string, number, string]>(`SELECT name, "unique", origin FROM pragma_index_list('${table}')`);
    for (const [index, unique, origin] of indexes) {
      if (origin === "c") shape.indexes.push(index);
      if (!unique || origin === "pk") continue;
      const names = await db.values<[string]>(`SELECT name FROM pragma_index_info('${index}') ORDER BY seqno`);
      shape.unique.push(`${table}(${names.map(([name]) => name).join(", ")})`);
    }
  }
  shape.unique.sort();
  shape.indexes.sort();
  return shape;
}

async function postgresShape(db: DB): Promise<Shape> {
  const shape: Shape = { columns: {}, unique: [], indexes: [] };
  const columns = await db.values<[string, string, string, string, string | null]>(`
    SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name <> 'rowid' ORDER BY table_name, column_name COLLATE "C"`);
  for (const [table, name, type, nullable, fallback] of columns) {
    if (!OWN_TABLES.test(table)) shape.columns[`${table}.${name}`] = describeColumn(type, nullable === "NO", fallback);
  }
  const indexes = await db.values<[string, string, boolean, boolean, string]>(`
    SELECT i.indrelid::regclass::text, i.indexrelid::regclass::text, i.indisunique,
      EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid),
      (SELECT string_agg(pg_get_indexdef(i.indexrelid, n, true), ', ' ORDER BY n) FROM generate_series(1, i.indnkeyatts) n)
    FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid WHERE t.relnamespace = current_schema()::regnamespace`);
  for (const [table, index, unique, constraint, names] of indexes) {
    if (OWN_TABLES.test(table) || names === "rowid") continue;
    if (!constraint) shape.indexes.push(index);
    if (unique) shape.unique.push(`${table}(${names})`);
  }
  shape.unique.sort();
  shape.indexes.sort();
  return shape;
}
