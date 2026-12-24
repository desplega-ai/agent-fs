import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { dispatchOp } from "../index.js";
import { getS3Key } from "../versioning.js";
import type { GlobResult, LsResult, OpContext, TreeResult } from "../types.js";

afterEach(() => { setSystemTime(); });

const key = (ctx: OpContext, path: string) => getS3Key(ctx.orgId, ctx.driveId, path);
const put = (ctx: OpContext, path: string, body = "stored") => ctx.s3.putObject(key(ctx, path), body);
const write = (ctx: OpContext, path: string) => dispatchOp(ctx, "write", { path, content: path });
const names = async (ctx: OpContext, path: string) =>
  ((await dispatchOp(ctx, "ls", { path })) as LsResult).entries.map((entry) => entry.type === "directory" ? `${entry.name}/` : entry.name);
/** List, let the comparison finish, and list again. */
async function settled(ctx: OpContext, path: string): Promise<string[]> {
  setSystemTime(new Date(Date.now() + 61_000));
  await names(ctx, path);
  await Bun.sleep(20);
  return names(ctx, path);
}

describe("listings when storage and SQLite disagree", () => {
  test("a folder without any row shows its objects at once", async () => {
    const { ctx } = createTestContext();
    await write(ctx, "/keep.md");
    await put(ctx, "/imported/raw.bin");
    expect(await names(ctx, "/imported")).toEqual(["raw.bin"]);
  });

  test("an object next to other files shows in the listing after the next one", async () => {
    const { ctx } = createTestContext();
    await write(ctx, "/docs/a.md");
    for (const path of ["/docs/b.md", "/docs/new/c.md", "/docs/marker/"]) await put(ctx, path);
    expect(await names(ctx, "/docs")).toEqual(["a.md"]);
    await Bun.sleep(20);
    const { entries } = (await dispatchOp(ctx, "ls", { path: "/docs" })) as LsResult;
    expect(entries.map((entry) => entry.name)).toEqual(["marker", "new", "a.md", "b.md"]);
    expect(entries.at(-1)).toMatchObject({ size: 6 });
    expect(entries.at(-1)!.author).toBeUndefined();

    await dispatchOp(ctx, "glob", { pattern: "**" });
    await Bun.sleep(20);
    expect(((await dispatchOp(ctx, "glob", { pattern: "**" })) as GlobResult).matches.map((match) => match.path))
      .toEqual(["/docs/a.md", "/docs/b.md", "/docs/new/c.md"]);
    const { tree } = (await dispatchOp(ctx, "tree", {})) as TreeResult;
    expect(tree[0].children!.map((entry) => entry.name)).toEqual(["a.md", "b.md", "marker", "new"]);
  });

  test("an object deleted or replaced in storage stops showing its old state", async () => {
    const { ctx } = createTestContext();
    for (const path of ["/docs/a.md", "/docs/b.md", "/docs/sub/c.md"]) await write(ctx, path);
    await put(ctx, "/docs/raw.bin", "12");
    expect(await settled(ctx, "/docs")).toEqual(["sub/", "a.md", "b.md", "raw.bin"]);
    for (const path of ["/docs/b.md", "/docs/sub/c.md"]) await ctx.s3.deleteObject(key(ctx, path));
    await put(ctx, "/docs/raw.bin", "12345");
    expect(await settled(ctx, "/docs")).toEqual(["a.md", "raw.bin"]);
    const { entries } = (await dispatchOp(ctx, "ls", { path: "/docs" })) as LsResult;
    expect(entries[1].size).toBe(5);
    // A write brings the folder back at once.
    await write(ctx, "/docs/sub/c.md");
    expect(await names(ctx, "/docs")).toEqual(["sub/", "a.md", "raw.bin"]);
  });

  test("a change through agent-fs shows at once, also while a comparison runs", async () => {
    const { ctx } = createTestContext();
    for (const path of ["/docs/a.md", "/docs/b.md"]) await write(ctx, path);
    await put(ctx, "/docs/raw.bin");
    expect(await settled(ctx, "/docs")).toEqual(["a.md", "b.md", "raw.bin"]);
    await dispatchOp(ctx, "rm", { path: "/docs/raw.bin" });
    expect(await names(ctx, "/docs")).toEqual(["a.md", "b.md"]);

    const list = ctx.s3.listObjects.bind(ctx.s3);
    let release = () => {};
    ctx.s3.listObjects = async (...args) => {
      const before = await list(...args);
      await new Promise<void>((resolve) => { release = resolve; });
      return before;
    };
    setSystemTime(new Date(Date.now() + 61_000));
    await names(ctx, "/docs");
    await Bun.sleep(5);
    await dispatchOp(ctx, "rm", { path: "/docs/b.md" });
    await write(ctx, "/docs/new/d.md");
    release();
    await Bun.sleep(5);
    expect(await names(ctx, "/docs")).toEqual(["new/", "a.md"]);
  });

  test("a folder shows exactly while a file in it does, whichever listing compared last", async () => {
    const { ctx } = createTestContext();
    for (const path of ["/keep.md", "/p/a.md", "/q/1.md", "/q/2.md"]) await write(ctx, path);
    for (const path of ["/p/direct.md", "/new/raw.bin"]) await put(ctx, path);
    for (const path of ["/q/1.md", "/q/2.md"]) await ctx.s3.deleteObject(key(ctx, path));
    expect(await settled(ctx, "/")).toEqual(["new/", "p/", "keep.md"]);
    // A full comparison must keep the folders that a plain listing found.
    setSystemTime(new Date(Date.now() + 61_000));
    for (let i = 0; i < 2; i++) {
      const { matches } = (await dispatchOp(ctx, "glob", { pattern: "**" })) as GlobResult;
      if (i > 0) expect(matches.map((match) => match.path)).toEqual(["/keep.md", "/new/raw.bin", "/p/a.md", "/p/direct.md"]);
      await Bun.sleep(20);
    }
    expect(await names(ctx, "/")).toEqual(["new/", "p/", "keep.md"]);
    // Removing the recorded file leaves the direct one, removing the last file ends the folder.
    await dispatchOp(ctx, "rm", { path: "/p/a.md" });
    await dispatchOp(ctx, "rm", { path: "/new/raw.bin" });
    expect(await names(ctx, "/")).toEqual(["p/", "keep.md"]);
    // A write into a folder whose files are gone shows that file only.
    await write(ctx, "/q/1.md");
    expect(await names(ctx, "/q")).toEqual(["1.md"]);
  });

  test("a folder is compared at most once a minute, and again after a failure", async () => {
    const { ctx } = createTestContext();
    await write(ctx, "/docs/a.md");
    const list = spyOn(ctx.s3, "listObjects").mockRejectedValueOnce(new Error("storage down"));
    const logged = spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 6; i++) {
      expect(await names(ctx, "/docs")).toEqual(["a.md"]);
      await Bun.sleep(2);
    }
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("many folders of one drive are compared two at a time", async () => {
    const { ctx } = createTestContext();
    for (let i = 0; i < 30; i++) await write(ctx, `/d${i}/a.md`);
    let active = 0, peak = 0, calls = 0;
    ctx.s3.listObjects = async () => {
      peak = Math.max(peak, ++active);
      calls++;
      await Bun.sleep(1);
      active--;
      return { objects: [], prefixes: [] };
    };
    await Promise.all(Array.from({ length: 30 }, (_, i) => names(ctx, `/d${i}`)));
    for (let i = 0; i < 200 && calls < 30; i++) await Bun.sleep(5);
    expect(calls).toBe(30);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
