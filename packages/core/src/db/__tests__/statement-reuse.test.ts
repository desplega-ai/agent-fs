import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, schema, type DB } from "../index.js";

const { favorites } = schema;
const star = (path: string, driveId = "1") => ({ userId: "u", driveId, path, kind: "file" as const, createdAt: new Date(0) });

describe("drizzle statement reuse", () => {
  let dir: string;
  let path: string;
  let db: DB;
  let raw: Database;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "agent-fs-stmt-"));
    path = join(dir, "test.db");
    db = createDatabase(path);
    raw = (db as any).$client;
    await db.insert(favorites).values(star("a")).run();
  });

  afterEach(() => {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const read = async (path: string) => (await db.select().from(favorites).where(eq(favorites.path, path)).get())?.driveId;

  test("$client is the real connection", () => {
    expect(raw).toBeInstanceOf(Database);
    expect(raw.filename).toBe(path);
  });

  test("compiles one SQL text once and binds new values each time", async () => {
    await db.insert(favorites).values(star("b", "2")).run();
    await read("a");
    const prepare = spyOn(raw, "prepare");
    const query = spyOn(raw, "query");
    expect(await read("a")).toBe("1");
    expect(await read("b")).toBe("2");
    expect(await read("missing")).toBeUndefined();
    expect(prepare).not.toHaveBeenCalled();
    expect(new Set(query.mock.results.map((r) => r.value)).size).toBe(1);
    prepare.mockRestore();
    query.mockRestore();
  });

  test("a reused statement sees a schema change", async () => {
    expect(await read("a")).toBe("1");
    const other = new Database(path);
    other.exec("CREATE TABLE next AS SELECT * FROM favorites; UPDATE next SET drive_id = 'new table'; DROP TABLE favorites; ALTER TABLE next RENAME TO favorites;");
    other.close();
    expect(await read("a")).toBe("new table");
  });

  test("a reused statement works again after a constraint error, a lock and a rollback", async () => {
    const insert = (path: string) => db.insert(favorites).values(star(path)).run();
    await expect(insert("a")).rejects.toThrow("UNIQUE constraint failed");
    await insert("c");

    raw.exec("PRAGMA busy_timeout=0");
    const other = new Database(path);
    other.exec("BEGIN IMMEDIATE");
    await expect(insert("d")).rejects.toThrow("locked");
    other.exec("ROLLBACK");
    await insert("d");

    await expect(
      db.transaction(async (tx) => {
        await tx.insert(favorites).values(star("e")).run();
        throw new Error("stop");
      })
    ).rejects.toThrow("stop");
    expect(await read("d")).toBe("1");
    expect(await read("e")).toBeUndefined();

    // No reused statement keeps a read or write open, or this reports busy.
    expect(other.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
    other.close();
  });
});
