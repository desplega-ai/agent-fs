import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../../db/index.js";
import { ValidationError } from "../../errors.js";
import { createTestContext } from "../../test-utils.js";
import { createUser } from "../../identity/users.js";
import { listDrives } from "../../identity/drives.js";
import { listUserOrgs } from "../../identity/orgs.js";
import { grep } from "../grep.js";
import type { OpContext } from "../types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

/** The same documents in a file-backed drive (the worker reads) and an in-memory one (rows are posted). */
async function setup(docs: Array<[string, string]>) {
  const dir = mkdtempSync(join(tmpdir(), "agent-fs-grep-"));
  const db = createDatabase(join(dir, "agent-fs.db"));
  const sqlite = (db as unknown as { $client: Database }).$client;
  cleanups.push(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const drive = async (email: string) => {
    const { user } = await createUser(db, { email });
    const orgId = (await listUserOrgs(db, user.id))[0].id;
    return { orgId, driveId: (await listDrives(db, orgId))[0].id, userId: user.id };
  };
  const memory = (await createTestContext()).ctx;
  const file: OpContext = { ...memory, db, ...await drive("a@example.test") };
  const other: OpContext = { ...memory, db, ...await drive("b@example.test") };
  for (const ctx of [file, memory]) {
    for (const [path, content] of docs) await ctx.db.search.putDocument({ path, driveId: ctx.driveId, content });
  }
  return { file, memory, other, sqlite };
}

/** Fails any main-thread read of the indexed text, so only the worker can answer. */
function forbidMainThreadRead(sqlite: Database): void {
  const prepare = sqlite.prepare.bind(sqlite);
  (sqlite as unknown as { prepare: unknown }).prepare = (sql: string) => {
    if (sql.includes("files_fts_docs")) throw new Error("grep read the index on the main thread");
    return prepare(sql);
  };
}

describe("grep reads the index inside its worker", () => {
  const DOCS: Array<[string, string]> = [
    ["/a_b/one.md", "alpha\nbeta\r\n\ngamma beta"],
    ["/axb/two.md", "beta"],
    ["/Docs/Ünï.md", "café beta\n日本語 beta\n"],
    ["/docs/empty.md", ""],
    ["/top.txt", "beta at the end without a newline"],
  ];

  test("same matches as posting the rows, without a main-thread read", async () => {
    const { file, memory, sqlite } = await setup(DOCS);
    forbidMainThreadRead(sqlite);
    for (const path of ["/", "/a_b", "/docs", "/Docs/", "/top.txt", "/nothing"]) {
      for (const pattern of ["beta", "^beta$", "^$", "語", "(alpha|gamma)", "absent"]) {
        const got = await grep(file, { path, pattern });
        expect(got, `${path} ${pattern}`).toEqual(await grep(memory, { path, pattern }));
      }
    }
    expect((await grep(file, { path: "/a_b", pattern: "beta" })).matches).toEqual([
      { path: "/a_b/one.md", lineNumber: 2, content: "beta\r" },
      { path: "/a_b/one.md", lineNumber: 4, content: "gamma beta" },
    ]);
  });

  test("sees the latest write and delete, and never another drive", async () => {
    const { file, other } = await setup([["/a.md", "before"]]);
    await other.db.search.putDocument({ path: "/secret.md", driveId: other.driveId, content: "before after" });
    await file.db.search.putDocument({ path: "/a.md", driveId: file.driveId, content: "after" });
    expect((await grep(file, { path: "/", pattern: "before" })).matches).toEqual([]);
    expect((await grep(file, { path: "/", pattern: "after" })).matches.map((m) => m.path)).toEqual(["/a.md"]);
    await file.db.search.deleteDocument({ path: "/a.md", driveId: file.driveId });
    expect((await grep(file, { path: "/", pattern: "after" })).matches).toEqual([]);
  });

  test("the time limit holds, and a pattern that is still running does not hold the write-ahead log", async () => {
    const slow = "a".repeat(22) + "!";
    const { file, sqlite } = await setup([
      ["/endless/one.txt", "a".repeat(40) + "!"],
      ...Array.from({ length: 400 }, (_, i): [string, string] => [`/slow/${i}.txt`, slow]),
    ]);
    for (const path of ["/endless", "/slow"]) {
      const started = performance.now();
      const err = await grep(file, { path, pattern: "^(a+)+$" }, 200).catch((e) => e);
      expect(err, path).toBeInstanceOf(ValidationError);
      expect(performance.now() - started, path).toBeLessThan(3_000);
    }
    // An open read in the abandoned worker would make this report busy = 1.
    sqlite.exec("PRAGMA busy_timeout = 0");
    await file.db.search.putDocument({ path: "/later.md", driveId: file.driveId, content: "later" });
    expect(sqlite.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
  }, 15_000);

  // Aborted before the worker reports that it read the index, and while its pattern runs.
  test.each([0, 150])("a caller that leaves after %d ms gets its answer at once and leaves no read open", async (ms) => {
    const { file, sqlite } = await setup([["/endless/one.txt", "a".repeat(40) + "!"]]);
    const controller = new AbortController();
    const left = Bun.sleep(ms).then(() => { controller.abort(); return performance.now(); });
    const err = await grep({ ...file, signal: controller.signal }, { path: "/", pattern: "^(a+)+$" }).catch((e) => e);
    expect(err).toBe(controller.signal.reason);
    expect(performance.now() - await left).toBeLessThan(1_000);

    await Bun.sleep(300);
    sqlite.exec("PRAGMA busy_timeout = 0");
    await file.db.search.putDocument({ path: "/later.md", driveId: file.driveId, content: "later" });
    expect(sqlite.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
  });
});
