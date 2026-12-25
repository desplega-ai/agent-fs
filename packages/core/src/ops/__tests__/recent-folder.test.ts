import { describe, expect, test } from "bun:test";
import { schema } from "../../db/index.js";
import { createTestContext } from "../../test-utils.js";
import { recent } from "../recent.js";
import { rm } from "../rm.js";
import type { OpContext } from "../types.js";
import { write } from "../write.js";

describe("recent under a folder", () => {
  const paths = async (ctx: OpContext, path: string) =>
    (await recent(ctx, { path, limit: 1_000 })).entries.map((entry) => entry.path).sort();

  test("matches every spelling of the prefix, literal wildcards and deleted files", async () => {
    const { ctx } = await createTestContext();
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
    const { ctx } = await createTestContext();
    for (const path of ["/a.md", "/😀/b.md", "/😁/c.md", "/\ud83d/d.md"]) await write(ctx, { path, content: "text" });
    expect(await paths(ctx, "/😀")).toEqual(["/😀/b.md"]);
    expect(await paths(ctx, "/\ud83d")).toEqual(["/\ufffd/d.md"]);
  });

  test("a folder with many files gives the same rows as a small one", async () => {
    const { ctx, db } = await createTestContext();
    const at = new Date(100_000);
    const files = Array.from({ length: 1_200 }, (_, i) => ({ path: `/big/${i}.md`, driveId: ctx.driveId, author: "u", createdAt: at }));
    await db.insert(schema.files).values(files.map((file) => ({ ...file, size: 1, modifiedAt: at }))).run();
    await db.insert(schema.fileVersions).values(files.map((file) => ({ ...file, version: 1, s3VersionId: "v", operation: "write" as const }))).run();
    const all = (await recent(ctx, { path: "/BIG", limit: 1_200 })).entries.map((entry) => entry.path);
    expect(all).toHaveLength(1_200);
    // Versions of one second keep their insertion order on both sides of the limit of 1,000 versions.
    const few = (await recent(ctx, { path: "/BIG/1", limit: 1_200 })).entries.map((entry) => entry.path);
    expect(few).toHaveLength(311);
    expect(few).toEqual(all.filter((path) => path.startsWith("/big/1")));
  });
});
