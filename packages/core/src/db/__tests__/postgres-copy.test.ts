import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { copyToPostgres, openPostgresDatabase } from "@/storage-postgres";
import { openCopySource, openSqliteDatabase, type SqliteDatabase } from "@/storage-sqlite";
import { listDrives } from "../../identity/drives.js";
import { listUserOrgs } from "../../identity/orgs.js";
import { createUser } from "../../identity/users.js";
import { dispatchOp } from "../../ops/index.js";
import type { OpContext } from "../../ops/types.js";
import { withEmptyDatabase } from "../../test-postgres.js";
import { createTestDb, MockS3Client, onPostgres, recordQueries, storedVectors } from "../../test-utils.js";
import type { DB } from "../index.js";

const LONG = Array.from({ length: 9_000 }, (_, i) => `word${i}`).join(" ");
const GAP = `${LONG} ${"\0".repeat(600_000)} ${LONG}`.replaceAll("word", "term");
const VECTOR = new Float32Array(768).map((_, i) => Math.sin(i) / 3);

describe.skipIf(!onPostgres)("copying a SQLite database to Postgres", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-fs-copy-"));
  const file = join(dir, "source.db");
  let sqlite: SqliteDatabase;
  let ctx: OpContext;

  beforeAll(async () => {
    // Stays open: the newest writes are in the WAL, not in the file.
    sqlite = openSqliteDatabase(file);
    const { user } = await createUser(sqlite, { email: "copy@example.com" });
    const [org] = await listUserOrgs(sqlite, user.id);
    const [drive] = await listDrives(sqlite, org.id);
    ctx = { db: sqlite, s3: new MockS3Client(), orgId: org.id, driveId: drive.id, userId: user.id, embeddingProvider: null };

    for (let i = 0; i < 1_200; i++) await sqlite.search.putDocument({ driveId: "bulk", path: `/${i}.md`, content: `bulk text ${i}` });
    await dispatchOp(ctx, "write", { path: "/notes/a.md", content: "zebra crossing café 日本 \u{1F600}" });
    await dispatchOp(ctx, "write", { path: "/notes/a.md", content: "zebra crossing, second version" });
    await dispatchOp(ctx, "write", { path: "/long.md", content: LONG });
    await dispatchOp(ctx, "write", { path: "/gap.txt", content: GAP });
    await dispatchOp(ctx, "write", { path: "/nul.txt", content: "before\0after" });
    await dispatchOp(ctx, "write", { path: "/gone.md", content: "removed" });
    await dispatchOp(ctx, "rm", { path: "/gone.md" });
    await dispatchOp(ctx, "comment-add", { path: "/notes/a.md", body: "first" });
    await sqlite.search.insertVectors([{ chunkId: 41, driveId: ctx.driveId, vector: VECTOR }]);
    // The highest id is gone. Its number must not come back.
    await sqlite.run(sql`INSERT INTO content_chunks (id, file_path, drive_id, chunk_index, content, char_offset, token_count)
      VALUES (41, '/notes/a.md', ${ctx.driveId}, 0, 'zebra', 0, 1), (90, '/notes/a.md', ${ctx.driveId}, 1, 'last', 0, 1)`);
    await sqlite.run(sql`DELETE FROM content_chunks WHERE id = 90`);
  });
  afterAll(async () => {
    await sqlite?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const copy = async (target: DB = createTestDb(), from = file) => {
    const source = openCopySource(from);
    const copied: { table: string; rows: number; replacedText: number }[] = [];
    try {
      await copyToPostgres(source, target, (table) => copied.push(table));
    } finally {
      source.close();
    }
    return { target, copied };
  };

  test("every row arrives, search works, and the source keeps its bytes", async () => {
    const bytes = () => [file, `${file}-wal`].map((path) => Bun.hash(readFileSync(path)));
    const before = bytes();
    const target = createTestDb();
    const indexes = () => target.values("SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname");
    const indexesBefore = await indexes();
    const { copied } = await copy(target);
    expect(bytes()).toEqual(before);
    // The copy builds the search indexes again.
    expect(await indexes()).toEqual(indexesBefore);

    for (const { table, rows } of copied) {
      expect({ table, rows }).toEqual({ table, rows: await sqlite.$count(sql.raw(table)) });
    }
    expect(copied.filter(({ rows }) => rows > 0).map(({ table }) => table).sort()).toEqual([
      "chunk_vectors", "comments", "content_chunks", "drive_members", "drives", "events", "file_versions", "files",
      "files_fts_docs", "org_members", "orgs", "users",
    ]);
    // Postgres text cannot hold NUL.
    expect(copied.filter((table) => table.replacedText > 0).map(({ table }) => table)).toEqual(["files_fts_docs"]);

    const there = { ...ctx, db: target };
    for (const pattern of ["zebra", "word8999", "term8999", "after", '"bulk text 7"']) {
      const paths = async (on: OpContext) => (await dispatchOp(on, "fts", { pattern }) as { matches: { path: string }[] }).matches.map((m) => m.path);
      expect(await paths(there)).toEqual(await paths(ctx));
    }
    // As a write stores them. The gap is in none of them.
    const texts = (db: DB) => db.values<[string, number, string]>("SELECT path, part, t.content FROM files_fts_texts t JOIN files_fts_docs ON id = doc_id ORDER BY path, part");
    const written = createTestDb();
    for (const [path, content] of [["/long.md", LONG], ["/gap.txt", GAP]]) await written.search.putDocument({ driveId: ctx.driveId, path, content });
    const copiedTexts = await texts(target);
    expect(copiedTexts.filter(([path]) => path === "/long.md")).toHaveLength(3);
    expect(copiedTexts.reduce((sum, [, , text]) => sum + text.length, 0)).toBeLessThan(4 * LONG.length);
    expect(Bun.deepEquals(copiedTexts, await texts(written))).toBe(true);
    expect((await storedVectors(target)).map((vector) => new Float32Array(vector))).toEqual([VECTOR]);

    // Writes go on after the last number that SQLite gave out.
    const { id } = await target.get<{ id: number }>(sql`INSERT INTO content_chunks (file_path, drive_id, chunk_index, content, char_offset, token_count)
      VALUES ('/new', ${ctx.driveId}, 0, 'new', 0, 1) RETURNING id`);
    expect(id).toBe(91);
    expect(await dispatchOp(there, "write", { path: "/notes/a.md", content: "third" })).toMatchObject({ version: 3 });
  }, 30_000);

  test.each([["64MB", "256MB"], ["300MB", "300MB"]])("with maintenance_work_mem %s it uses %s, and no SERIALIZABLE transaction", async (configured, used) => {
    await withEmptyDatabase(async (url, admin) => {
      await admin.unsafe(`ALTER DATABASE ${new URL(url).pathname.slice(1)} SET maintenance_work_mem = '${configured}'`);
      const target = await openPostgresDatabase(url);
      await target.run("CREATE SCHEMA seen");
      await target.run("CREATE TABLE seen.settings (memory TEXT, isolation TEXT)");
      await target.run(sql.raw(`CREATE FUNCTION seen.note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO seen.settings VALUES (current_setting('maintenance_work_mem'), current_setting('transaction_isolation'));
        RETURN NULL; END $$`));
      await target.run("CREATE TRIGGER note AFTER INSERT ON users EXECUTE FUNCTION seen.note()");
      await copy(target);
      expect(await target.values("SELECT DISTINCT memory, isolation FROM seen.settings")).toEqual([[used, "repeatable read"]]);
      await target.close();
    });
  }, 30_000);

  test("a write and a copy send the texts of a large file in several statements", async () => {
    const large = { driveId: "d1", path: "/large.txt", content: Array.from({ length: 9_000 }, (_, i) => `${i}`.padEnd(1_000, "x")).join(" ") };
    const from = openSqliteDatabase(join(dir, "large.db"));
    await from.search.putDocument(large);
    const [written, copied] = [createTestDb(), createTestDb()];
    const statements = [written, copied].map(recordQueries);
    await written.search.putDocument(large);
    await copy(copied, join(dir, "large.db"));
    await from.close();
    for (const queries of statements) {
      const sizes = queries.filter((query) => /INSERT INTO files_fts_texts/.test(query.sql)).map(({ params }) => params.join("").length);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(9_000_000);
      expect(Math.max(...sizes)).toBeLessThan(4_500_000);
    }
  }, 30_000);

  test("a target with rows is refused", async () => {
    const target = createTestDb();
    await createUser(target, { email: "copy@example.com" });
    await expect(copy(target)).rejects.toThrow("The Postgres database is not empty");
  }, 30_000);

  test("one changed value fails the copy, and nothing is kept", async () => {
    const target = createTestDb();
    await target.run(sql.raw(`CREATE FUNCTION change() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.path = '/long.md' THEN NEW.size := NEW.size + 1; END IF; RETURN NEW; END $$`));
    await target.run(sql`CREATE TRIGGER change BEFORE INSERT ON files FOR EACH ROW EXECUTE FUNCTION change()`);
    await expect(copy(target)).rejects.toThrow(/^files differs after the copy: source 5 rows, checksum \w+, target 5 rows, checksum/);
    expect(await target.$count(sql.raw("users"))).toBe(0);
  }, 30_000);

  test("a column that Postgres does not have is refused", async () => {
    await sqlite.run(sql`ALTER TABLE meta ADD COLUMN extra TEXT`);
    try {
      await expect(copy()).rejects.toThrow("another schema than this release: meta.extra is unknown");
    } finally {
      await sqlite.run(sql`ALTER TABLE meta DROP COLUMN extra`);
    }
  }, 30_000);
});
