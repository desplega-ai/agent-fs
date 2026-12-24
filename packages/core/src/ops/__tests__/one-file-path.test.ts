import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { grep } from "../grep.js";
import { reindex } from "../reindex.js";
import type { OpContext } from "../types.js";
import { write } from "../write.js";

async function setup() {
  const { ctx } = await createTestContext();
  for (const path of ["/docs/a.md", "/docs/a.md.bak", "/docs/b.md"]) await write(ctx, { path, content: "needle" });
  return ctx;
}

const grepPaths = async (ctx: OpContext, path: string) =>
  (await grep(ctx, { pattern: "needle", path })).matches.map((match) => match.path);

describe("a path that names one file", () => {
  test("grep reads that file only", async () => {
    const ctx = await setup();
    expect(await grepPaths(ctx, "/docs/a.md")).toEqual(["/docs/a.md"]);
    expect(await grepPaths(ctx, "docs/a.md")).toEqual(["/docs/a.md"]);
    // As cat and stat do.
    expect(await grepPaths(ctx, "/docs/a.md/")).toEqual(["/docs/a.md"]);
    expect((await grepPaths(ctx, "/docs")).sort()).toEqual(["/docs/a.md", "/docs/a.md.bak", "/docs/b.md"]);
  });

  test("reindex takes that file only", async () => {
    const ctx = await setup();
    // With no embedding provider, a file that reindex took counts as skipped.
    expect(await reindex(ctx, { path: "/docs/a.md" })).toEqual({ reindexed: 0, failed: 0, skipped: 1 });
    expect(await reindex(ctx, { path: "/docs" })).toEqual({ reindexed: 0, failed: 0, skipped: 3 });
  });
});
