import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { checkPostgres, holdServerLock, openPostgresDatabase } from "@/storage-postgres";
import { checkSession } from "@/storage-postgres/check";
import { currentCopyTables } from "@/storage-sqlite";
import { createUser } from "../../identity/users.js";
import { withEmptyDatabase } from "../../test-postgres.js";
import { onPostgres } from "../../test-utils.js";

const check = (url: string) => checkPostgres(url, currentCopyTables().keys());

/** The checks that failed: name to "detail | fix". */
const failures = async (url: string) =>
  Object.fromEntries((await check(url)).filter(({ status }) => status === "fail").map(({ name, detail, fix }) => [name, `${detail} | ${fix}`]));

const sqlOn = async (url: string, ...statements: string[]): Promise<unknown[][]> => {
  await using db = new SQL(url, { max: 1 });
  for (const statement of statements.slice(0, -1)) await db.unsafe(statement);
  return await db.unsafe(statements.at(-1)!).values();
};

describe.skipIf(!onPostgres)("the check before a move to Postgres", () => {
  test("passes on an empty database, and leaves nothing there", async () => {
    await withEmptyDatabase(async (url) => {
      const objects = () => sqlOn(url, `SELECT 'relation', relname::text FROM pg_class UNION ALL SELECT 'function', proname FROM pg_proc
        UNION ALL SELECT 'type', typname FROM pg_type UNION ALL SELECT 'extension', extname FROM pg_extension ORDER BY 1, 2`);
      const before = await objects();
      const checks = await check(url);
      expect(checks.map(({ name }) => name)).toEqual([
        "Connection", "Server version", "Encoding", "pgvector", "Create tables", "Empty target", "Free connections", "Direct connection", "Round trip",
      ]);
      expect(checks.filter(({ status }) => status === "fail")).toEqual([]);
      expect(await objects()).toEqual(before);
    });
  }, 30_000);

  test("names the statement for each right that the role does not have", async () => {
    await withEmptyDatabase(async (url, admin) => {
      const name = new URL(url).pathname.slice(1);
      const role = `${name}_role`;
      await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'secret' CONNECTION LIMIT 20`);
      const asRole = Object.assign(new URL(url), { username: role, password: "secret" }).href;
      try {
        const denied = await failures(asRole);
        expect(Object.keys(denied)).toEqual(["pgvector", "Create tables", "Free connections"]);
        expect(denied.pgvector).toBe(`permission denied to create extension "vector" | An administrator runs in database ${name}: CREATE EXTENSION vector;`);
        expect(denied["Create tables"]).toBe(`permission denied for schema public | An administrator runs: ALTER DATABASE ${name} OWNER TO ${role};`);
        expect(denied["Free connections"]).toStartWith("20, and agent-fs uses up to 21");

        await sqlOn(url, "CREATE EXTENSION vector", `ALTER DATABASE ${name} OWNER TO ${role}`, `ALTER ROLE ${role} CONNECTION LIMIT 25`);
        expect(await failures(asRole)).toEqual({});
      } finally {
        await admin.unsafe(`ALTER DATABASE ${name} OWNER TO CURRENT_USER`);
        await admin.unsafe(`DROP ROLE ${role}`);
      }
    });
  }, 30_000);

  test("refuses a database that something else uses, and takes one with only the empty tables", async () => {
    await withEmptyDatabase(async (url) => {
      await sqlOn(url, "CREATE TABLE users (id INTEGER)", "CREATE VIEW tasks AS SELECT 1");
      expect(await failures(url)).toEqual({
        "Empty target": "the schema has tables or views of another program: tasks, users | Use a new database for agent-fs alone",
      });
      await sqlOn(url, "DROP VIEW tasks", "DROP TABLE users");

      const db = await openPostgresDatabase(url);
      expect(await failures(url)).toEqual({});
      const lock = await holdServerLock(url, () => {}, 0);
      expect((await failures(url))["Empty target"]).toStartWith("an agent-fs server uses this database");
      await lock.release();
      await db.run("UPDATE agent_fs_schema SET version = version + 1");
      expect((await failures(url))["Create tables"]).toContain("created by a newer agent-fs");
      await db.run("UPDATE agent_fs_schema SET version = version - 1");
      await createUser(db, { email: "check@example.com" });
      await db.close();
      expect((await failures(url))["Empty target"]).toMatch(/^\w+ has rows \| /);
    });
  }, 30_000);

  test("refuses another encoding", async () => {
    await withEmptyDatabase(async (url) => {
      expect((await failures(url)).Encoding).toStartWith("SQL_ASCII | CREATE DATABASE <name> OWNER ");
    }, "ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0");
  }, 30_000);

  test("stops at a connection that fails, without the password", async () => {
    const checks = await check("postgres://someone:hunter2@127.0.0.1:1/agent_fs");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: "fail", name: "Connection" });
    expect(JSON.stringify(checks)).not.toContain("hunter2");
  });
});

test("the check before a move to Postgres sees a pooler that moves sessions between server processes", async () => {
  /** A session that gets its process from `pid`, and keeps the settings of agent-fs. */
  const session = (pid: () => number) => (async () => [{ pid: pid(), setting: "relaxed_order" }]) as unknown as SQL;
  const status = async (first: () => number, second: () => number) => (await checkSession(session(first), session(second))).status;
  const rotate = () => {
    let query = 0;
    return () => 1 + (query++ % 2);
  };

  expect(await status(() => 1, () => 2)).toBe("pass");
  expect(await status(() => 1, () => 1)).toBe("fail");
  expect(await status(() => 1, rotate())).toBe("fail");
  const both = rotate();
  expect(await status(both, both)).toBe("fail");
});
