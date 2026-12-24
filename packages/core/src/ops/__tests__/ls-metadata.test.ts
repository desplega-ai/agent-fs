import { describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestContext } from "../../test-utils.js";
import { LIVE_ROWS } from "../live-files.js";
import { ls } from "../ls.js";

const modifiedAt = new Date("2025-02-03T00:00:00Z");

function setup() {
  const { ctx } = createTestContext();
  const sqlite = (ctx.db as unknown as { $client: Database }).$client;
  const insert = sqlite.prepare(
    "INSERT INTO files (path, drive_id, size, author, created_at, modified_at, is_deleted) VALUES (?, ?, ?, ?, 0, ?, ?)"
  );
  const row = (path: string, size = 42, deleted = false, driveId = ctx.driveId) =>
    insert.run(path, driveId, size, ctx.userId, modifiedAt.getTime() / 1000, Number(deleted));
  return { ctx, sqlite, row };
}

describe("ls reads SQLite", () => {
  test.each(["/", "/résumé_%/東京/"])("returns the live files and folders of exactly %s", async (prefix) => {
    const { ctx, sqlite, row } = setup();
    sqlite.prepare("INSERT INTO drives (id, org_id, name, created_at) VALUES (?, ?, ?, ?)").run("other-drive", ctx.orgId, "Other", 0);
    const names = ["100%.txt", "Case.txt", "O'Brien.txt", "a_b.txt", "cafe\u0301.txt", "café.txt", "case.txt", "東京.txt"];
    for (const [i, name] of names.entries()) {
      row(prefix + name, i);
      row(prefix + name, 999, false, "other-drive");
    }
    row(prefix + "deleted.txt", 999, true);
    row(prefix + "gone/deleted.txt", 999, true);
    row(prefix + "folder/deep/file.txt");
    row(prefix + "folder.txt/file.txt");
    row(prefix.slice(0, -1) + "0/sibling.txt");

    const { entries } = await ls(ctx, { path: prefix.slice(1) });
    expect(entries).toEqual([
      ...["folder.txt", "folder"].map((name) => ({ name, type: "directory" as const, size: 0 })),
      ...names.map((name, size) => ({ name, type: "file" as const, size, author: ctx.userId, modifiedAt })),
    ]);
  });

  test("a folder of 33,000 files comes back whole and in order", async () => {
    const { ctx, sqlite, row } = setup();
    const name = (i: number) => `file-${String(i).padStart(5, "0")}.txt`;
    sqlite.transaction(() => { for (let i = 0; i < 33_000; i++) row(`/large/${name(i)}`, i); })();
    const { entries } = await ls(ctx, { path: "/large" });
    expect(entries.map((entry) => entry.name)).toEqual(Array.from({ length: 33_000 }, (_, i) => name(i)));
  });

  test("seeks past the files of a sub-folder instead of reading them", async () => {
    const { ctx, sqlite, row } = setup();
    row("/top/visible.txt");
    sqlite.transaction(() => { for (let i = 0; i < 30_000; i++) row(`/top/nested/deeper/file-${i}.txt`); })();
    const query = sqlite.query(`${LIVE_ROWS} LIMIT ?`);
    const all = spyOn(query, "all");
    spyOn(sqlite, "query").mockReturnValue(query as never);
    expect((await ls(ctx, { path: "/top" })).entries.map((entry) => entry.name)).toEqual(["nested", "visible.txt"]);
    expect(all.mock.results.flatMap((result) => result.value as unknown[]).length).toBeLessThanOrEqual(4);
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${LIVE_ROWS}`).all(ctx.driveId, "/a", "/b") as Array<{ detail: string }>;
    expect(plan.map((step) => step.detail)).toEqual([
      "SEARCH files USING INDEX idx_files_live_drive_path (drive_id=? AND path>? AND path<?)",
    ]);
  });
});
