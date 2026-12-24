import { describe, expect, spyOn, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { dispatchOp } from "../index.js";
import { tree } from "../tree.js";
import type { TreeEntry } from "../types.js";

const prune = (entries: TreeEntry[], depth: number): TreeEntry[] =>
  entries.map((entry) => entry.type === "file" ? entry : { ...entry, children: depth > 1 ? prune(entry.children!, depth - 1) : [] });

// A file and a folder with one name, names that sort around "/", and names
// that UTF-16 and UTF-8 sort differently.
const paths = [
  "/a", "/a/one.txt", "/a/b/two.txt", "/a/b/c/three.txt", "/a/b/c/d/four.txt", "/a/b.txt", "/a/b0.txt",
  "/a.txt", "/a0.txt", "/deep/only/nested/file.txt", "/deep/only/nested/more/file.txt", "/half/live.txt", "/z.txt",
  "/\uFF21.txt", "/\u{1F600}.txt", "/\uFF21/file.txt", "/\u{1F600}/file.txt",
];

describe("tree --depth", () => {
  test.each([1, 2, 3, 4])("returns the full tree cut at depth %i, without waiting for storage", async (depth) => {
    const { ctx } = createTestContext();
    for (const path of [...paths, "/gone/file.txt", "/half/gone/file.txt"]) await dispatchOp(ctx, "write", { path, content: "x" });
    for (const path of ["/gone/file.txt", "/half/gone/file.txt"]) await dispatchOp(ctx, "rm", { path });
    spyOn(ctx.s3, "listObjects").mockImplementation(() => new Promise(() => {}));
    for (const path of ["/", "/a"]) {
      const full = (await tree(ctx, { path })).tree;
      expect(full.length).toBeGreaterThan(2);
      expect((await tree(ctx, { path, depth })).tree).toEqual(prune(full, depth));
    }
  });
});
