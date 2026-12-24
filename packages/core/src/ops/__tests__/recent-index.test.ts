import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { FILE_VERSIONS_RECENT_INDEX_SQL } from "../../db/raw.js";
import { recent } from "../recent.js";
import { rm } from "../rm.js";
import type { OpContext } from "../types.js";
import { write } from "../write.js";

test("the recent index preserves drive isolation, filters, limits, and tied timestamps", async () => {
  const { ctx, db } = createTestContext();
  const insert = db.$client.prepare("INSERT INTO file_versions (path, drive_id, version, s3_version_id, author, operation, created_at) VALUES (?, ?, ?, 'v', 'u', ?, ?)");
  try {
    db.$client.exec("PRAGMA foreign_keys=OFF");
    db.$client.transaction(() => {
      for (let i = 0; i < 20_000; i++) {
        insert.run(`/old/${i}.txt`, ctx.driveId, 1, "write", i);
        insert.run(`/other/${i}.txt`, "another-drive", 1, "write", i + 100_000);
      }
      insert.run("/docs/a.txt", ctx.driveId, 1, "write", 25_000);
      insert.run("/docs/a.txt", ctx.driveId, 2, "delete", 25_001);
      insert.run("/docs/b.txt", ctx.driveId, 1, "write", 25_001);
      db.$client.exec(`INSERT INTO files (path, drive_id, size, author, created_at, modified_at)
        SELECT DISTINCT path, drive_id, 1, 'u', 0, 0 FROM file_versions`);
    })();
    db.$client.exec("DROP INDEX idx_file_versions_drive_created");
    const requests = [{ limit: 5 }, { path: "/docs", limit: 2 }, { since: new Date(25_000_000), limit: 5 }];
    const before = await Promise.all(requests.map((params) => recent(ctx, params)));
    db.$client.exec(FILE_VERSIONS_RECENT_INDEX_SQL);
    expect(await Promise.all(requests.map((params) => recent(ctx, params)))).toEqual(before);
    expect(before[2].entries.map(({ path, operation }) => [path, operation])).toEqual([
      ["/docs/a.txt", "delete"], ["/docs/b.txt", "write"], ["/docs/a.txt", "write"],
    ]);
  } finally {
    db.$client.close();
  }
});

test("recent applies path and since together, and stays in its drive", async () => {
  const { ctx, db } = createTestContext();
  for (const content of ["old", "new"]) await write(ctx, { path: "/docs/a.md", content });
  await write(ctx, { path: "/other/b.md", content: "text" });
  db.$client.exec("UPDATE file_versions SET created_at = id * 100");
  db.$client.exec("INSERT INTO file_versions (path, drive_id, version, s3_version_id, author, operation, created_at) VALUES ('/docs/c.md', 'another-drive', 1, 'v', 'u', 'write', 500)");

  const { entries } = await recent(ctx, { path: "/docs/", since: new Date(150_000) });
  expect(entries.map(({ path, version }) => [path, version])).toEqual([["/docs/a.md", 2]]);
});

describe("recent under a folder", () => {
  const paths = async (ctx: OpContext, path: string) =>
    (await recent(ctx, { path, limit: 1_000 })).entries.map((entry) => entry.path).sort();

  test("matches every spelling of the prefix, literal wildcards and deleted files", async () => {
    const { ctx } = createTestContext();
    const files = ["/Docs/a.md", "/docs/b.md", "/docs-old/c.md", "/dOcS", "/100%_x/d.md", "/100ab/e.md", "/Übung/f.md", "/übung/g.md"];
    for (const path of files) await write(ctx, { path, content: "text" });
    await rm(ctx, { path: "/docs/b.md" });

    expect(await paths(ctx, "docs/")).toEqual(["/Docs/a.md", "/docs/b.md", "/docs/b.md"]);
    expect(await paths(ctx, "/DOCS")).toEqual(["/Docs/a.md", "/dOcS", "/docs-old/c.md", "/docs/b.md", "/docs/b.md"]);
    expect(await paths(ctx, "/100%_")).toEqual(["/100%_x/d.md"]);
    // SQLite's LIKE ignores the case of ASCII letters only.
    expect(await paths(ctx, "/ü")).toEqual(["/übung/g.md"]);
    expect(await paths(ctx, "/none")).toEqual([]);
  });

  test("matches emoji, and half of one as SQLite stores it", async () => {
    const { ctx } = createTestContext();
    for (const path of ["/a.md", "/😀/b.md", "/😁/c.md", "/\ud83d/d.md"]) await write(ctx, { path, content: "text" });
    expect(await paths(ctx, "/😀")).toEqual(["/😀/b.md"]);
    expect(await paths(ctx, "/\ud83d")).toEqual(["/\ufffd/d.md"]);
  });

  test("a folder with many files gives the same rows as a small one", async () => {
    const { ctx, db } = createTestContext();
    const insert = db.$client.prepare("INSERT INTO files (path, drive_id, size, author, created_at, modified_at) VALUES (?, ?, 1, 'u', 0, 0)");
    for (let i = 0; i < 1_200; i++) insert.run(`/big/${i}.md`, ctx.driveId);
    db.$client.exec(`INSERT INTO file_versions (path, drive_id, version, s3_version_id, author, operation, created_at)
      SELECT path, drive_id, 1, 'v', 'u', 'write', 100 FROM files`);
    const all = (await recent(ctx, { path: "/BIG", limit: 1_200 })).entries.map((entry) => entry.path);
    expect(all).toHaveLength(1_200);
    // Versions of one second keep their insertion order on both sides of the limit of 1,000 versions.
    const few = (await recent(ctx, { path: "/BIG/1", limit: 1_200 })).entries.map((entry) => entry.path);
    expect(few).toHaveLength(311);
    expect(few).toEqual(all.filter((path) => path.startsWith("/big/1")));
  });
});
