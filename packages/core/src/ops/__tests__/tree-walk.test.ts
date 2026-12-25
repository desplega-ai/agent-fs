import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStorageAdapter } from "../../storage/local-adapter.js";
import { createTestContext } from "../../test-utils.js";
import { tree } from "../tree.js";
import type { OpContext, TreeEntry } from "../types.js";
import { getS3Key } from "../versioning.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

type ListOptions = Parameters<OpContext["s3"]["listObjects"]>[1];
/** What a request asks for, undefined for the flat listing. */
const asked = ({ delimiter, maxKeys }: NonNullable<ListOptions> = {}) => (delimiter || maxKeys ? { delimiter, maxKeys } : undefined);

/** The key order of a bucket. */
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Lists `keys` the way a versioned bucket does: sorted, and with the prefixes of `emptied` keys still reported. */
async function setup(keys: string[], emptied: string[] = []) {
  const { ctx, db } = await createTestContext();
  cleanups.push(() => db.$client.close());
  const root = getS3Key(ctx.orgId, ctx.driveId, "/");
  const requests: ListOptions[] = [];
  const load = { active: 0, peak: 0 };
  ctx.s3.listObjects = async (prefix, options) => {
    requests.push(asked(options));
    load.peak = Math.max(load.peak, ++load.active);
    await Bun.sleep(0);
    load.active--;
    const objects: Array<{ key: string; size: number; lastModified: Date }> = [];
    const prefixes = new Set<string>();
    for (const key of [...keys, ...emptied].map((path) => root + path).sort(byBytes)) {
      if (!key.startsWith(prefix)) continue;
      const cut = options?.delimiter ? key.indexOf("/", prefix.length) : -1;
      if (cut >= 0) prefixes.add(key.slice(0, cut + 1));
      else if (keys.includes(key.slice(root.length))) objects.push({ key, size: 7, lastModified: new Date(0) });
    }
    return { objects: objects.slice(0, options?.maxKeys), prefixes: [...prefixes] };
  };
  const insert = db.$client.prepare("INSERT INTO files (path, drive_id, size, author, created_at, modified_at, is_deleted) VALUES (?, ?, 42, 'author', 0, 1, ?)");
  /** Live rows without objects, far below any depth limit: they only raise the count of files a walk avoids. */
  const addRows = (count: number, under = "") => db.$client.transaction(() => {
    for (let i = 0; i < count; i++) insert.run(`${under}/rows-only/2/3/4/5/6/${i}.txt`, ctx.driveId, 0);
  })();
  return { ctx, requests, load, insert, addRows };
}

/** `tree` without a depth reads the plain flat listing, so it is the reference. */
const prune = (entries: TreeEntry[], depth: number): TreeEntry[] =>
  entries.map((entry) => entry.type === "file" ? entry : { ...entry, children: depth > 1 ? prune(entry.children!, depth - 1) : [] });

const isFlat = (options: ListOptions) => options?.delimiter === undefined && options?.maxKeys === undefined;

// A file and a folder with one name, names that sort around "/", a marker with
// and without files, objects with no row, a deleted row, an empty segment, and
// names that UTF-16 and UTF-8 sort differently.
const keys = [
  "a", "a/", "a/one.txt", "a/b/two.txt", "a/b/c/three.txt", "a/b/c/d/four.txt", "a/b.txt", "a/b0.txt",
  "a.txt", "a0.txt", "marker/", "deep/only/nested/file.txt", "deep/only/nested/more/file.txt",
  "deleted-row.txt", "gap//file.txt", "half/live.txt", "z.txt",
  "\uFF21.txt", "\u{1F600}.txt", "\uFF21/file.txt", "\u{1F600}/file.txt",
];
const emptied = ["gone/file.txt", "gone/deep/file.txt", "half/gone/file.txt", "a/b/gone/file.txt"];

describe("tree --depth", () => {
  test.each([1, 2, 3, 4])("the walk and the flat listing return the full tree cut at depth %i", async (depth) => {
    const flat = await setup(keys, emptied);
    const walk = await setup(keys, emptied);
    walk.addRows(10_000);
    walk.addRows(10_000, "/a");
    for (const { insert, ctx } of [flat, walk]) {
      for (const path of ["/a", "/a/one.txt", "/a/b/two.txt", "/deep/only/nested/file.txt", "/half/live.txt"]) insert.run(path, ctx.driveId, 0);
      insert.run("/deleted-row.txt", ctx.driveId, 1);
    }
    const expected = prune((await tree(flat.ctx, {})).tree, depth);
    expect(expected.length).toBeGreaterThan(8);

    flat.requests.length = 0;
    expect((await tree(flat.ctx, { depth })).tree).toEqual(expected);
    expect(flat.requests).toEqual([undefined]);

    expect((await tree(walk.ctx, { depth })).tree).toEqual(expected);
    expect(walk.requests.some(isFlat)).toBe(false);
    expect(walk.load.peak).toBeLessThanOrEqual(8);

    // The same below a path, not only at the drive root.
    const below = prune((await tree(flat.ctx, { path: "/a" })).tree, depth);
    walk.requests.length = 0;
    expect((await tree(walk.ctx, { path: "/a", depth })).tree).toEqual(below);
    expect(walk.requests.some(isFlat)).toBe(false);
  });

  test("a level with too many folders costs one flat listing, not one request per folder", async () => {
    const { ctx, requests, addRows } = await setup(Array.from({ length: 60 }, (_, i) => `folder-${i}/sub/file.txt`));
    addRows(2_000);
    const result = await tree(ctx, { depth: 2 });
    expect(result.tree).toHaveLength(60);
    expect(result.tree[0].children).toEqual([{ name: "sub", type: "directory", children: [] }]);
    expect(requests).toEqual([{ delimiter: "/" }, undefined]);
  });

  test("many emptied folders cost one flat listing, not one check per folder", async () => {
    const { ctx, requests, addRows } = await setup(["live/file.txt"], Array.from({ length: 60 }, (_, i) => `gone-${i}/file.txt`));
    addRows(2_000);
    expect((await tree(ctx, { depth: 1 })).tree).toEqual([{ name: "live", type: "directory", children: [] }]);
    expect(requests).toEqual([{ delimiter: "/" }, undefined]);
  });

  test("files at the limit do not count: a walk could not avoid them", async () => {
    const { ctx, requests, insert } = await setup(["folder/a.txt"]);
    for (let i = 0; i < 2_000; i++) insert.run(`/folder/${i}.txt`, ctx.driveId, 0);
    await tree(ctx, { depth: 2 });
    expect(requests).toEqual([undefined]);
    requests.length = 0;
    await tree(ctx, { depth: 1 });
    expect(requests).toEqual([{ delimiter: "/" }]);
  });

  test("local storage returns the same tree from the walk and from the flat listing", async () => {
    const { ctx, addRows } = await setup([]);
    const root = await mkdtemp(join(tmpdir(), "afs-tree-walk-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    ctx.s3 = new LocalStorageAdapter({ root });
    for (const path of ["a.txt", "a/one.txt", "a/b/two.txt", "a/b/c/three.txt", "a/b/c/d/four.txt", "a0.txt", "deep/only/nested/file.txt", "\uFF21.txt", "\u{1F600}.txt"]) {
      await ctx.s3.putObject(getS3Key(ctx.orgId, ctx.driveId, "/" + path), "data");
    }
    const full = (await tree(ctx, {})).tree;
    const list = ctx.s3.listObjects.bind(ctx.s3);
    const requests: ListOptions[] = [];
    ctx.s3.listObjects = (prefix, options) => { requests.push(asked(options)); return list(prefix, options); };
    for (const depth of [1, 2, 3, 4]) expect((await tree(ctx, { depth })).tree).toEqual(prune(full, depth));
    expect(requests).toEqual([undefined, undefined, undefined, undefined]);
    requests.length = 0;
    addRows(1_000);
    for (const depth of [1, 2, 3, 4]) expect((await tree(ctx, { depth })).tree).toEqual(prune(full, depth));
    expect(requests.some(isFlat)).toBe(false);
  });
});
