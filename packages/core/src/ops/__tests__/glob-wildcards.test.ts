import { describe, test, expect, spyOn } from "bun:test";
import { dispatchOp } from "../index.js";
import { createTestContext } from "../../test-utils.js";

const MAX_MS = 250;

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; result: T }> {
  const started = performance.now();
  const result = await fn();
  return { ms: performance.now() - started, result };
}

describe("glob matching time stays bounded", () => {
  test("control: ordinary patterns match as before", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/docs/readme.md", content: "x" });
    await dispatchOp(ctx, "write", { path: "/docs/sub/deep.md", content: "x" });
    await dispatchOp(ctx, "write", { path: "/notes.txt", content: "x" });

    const top = (await dispatchOp(ctx, "glob", { pattern: "docs/*.md" })) as any;
    expect(top.matches.map((m: any) => m.path)).toEqual(["/docs/readme.md"]);

    const deep = (await dispatchOp(ctx, "glob", { pattern: "**/*.md" })) as any;
    expect(deep.matches.map((m: any) => m.path).sort()).toEqual(["/docs/readme.md", "/docs/sub/deep.md"]);

    const qm = (await dispatchOp(ctx, "glob", { pattern: "note?.txt" })) as any;
    expect(qm.matches.map((m: any) => m.path)).toEqual(["/notes.txt"]);
  });

  test("many wildcards against a long repetitive name finish quickly", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/" + "a".repeat(96), content: "x" });

    const { ms, result } = await timed(() =>
      dispatchOp(ctx, "glob", { pattern: "*a".repeat(6) + "b" })
    );

    expect((result as any).matches).toEqual([]);
    expect(ms).toBeLessThan(MAX_MS);
  }, 60_000);

  /** A drive whose listing is `paths`, without a write for each. */
  async function driveWith(paths: string[]) {
    const { ctx } = await createTestContext();
    const prefix = `${ctx.orgId}/drives/${ctx.driveId}/`;
    ctx.s3.listObjects = async () => ({
      objects: paths.map((path) => ({ key: prefix + path, size: 1, lastModified: new Date(0) })),
      prefixes: [],
    });
    return ctx;
  }

  test("random patterns match what the same regular expression matches", async () => {
    let seed = 7;
    const pick = (chars: string, max: number) => {
      let out = "";
      for (let n = (seed = (seed * 48271) % 2147483647) % (max + 1); n > 0; n--) {
        seed = (seed * 48271) % 2147483647;
        out += chars[seed % chars.length];
      }
      return out;
    };
    const paths = [...new Set(Array.from({ length: 300 }, () => pick("ab/", 7)))].filter((p) => p && !p.endsWith("/"));
    const ctx = await driveWith(paths);
    let matched = 0;
    for (let i = 0; i < 2_000; i++) {
      const pattern = pick("ab/?***", 8);
      const regex = pattern.replace(/\*\*\/?|\*|\?/g, (w) => (w === "?" ? "[^/]" : w === "*" ? "[^/]*" : ".*"));
      const expected = paths.filter((p) => new RegExp(`^${regex}$`).test(p)).map((p) => "/" + p);
      const { matches } = (await dispatchOp(ctx, "glob", { pattern })) as any;
      expect({ pattern, paths: matches.map((m: any) => m.path) }).toEqual({ pattern, paths: expected });
      matched += expected.length;
    }
    expect(matched).toBeGreaterThan(10_000);
  });

  test("a long pattern costs little when no path is long enough, or its wildcards repeat", async () => {
    const ctx = await driveWith(Array.from({ length: 2_000 }, (_, i) => "a".repeat(80) + i));
    for (const [pattern, count] of [["*a".repeat(2_000), 0], ["**/".repeat(1_300) + "*", 2_000]] as const) {
      const { ms, result } = await timed(() => dispatchOp(ctx, "glob", { pattern }));
      expect((result as any).matches).toHaveLength(count);
      expect(ms).toBeLessThan(MAX_MS);
    }
  });

  test("other requests get turns while many paths are matched", async () => {
    const ctx = await driveWith(Array.from({ length: 2_000 }, (_, i) => "a".repeat(200) + i));
    const turns = spyOn(globalThis, "setImmediate");
    try {
      await dispatchOp(ctx, "glob", { pattern: "*a".repeat(50) });
      expect(turns.mock.calls.length).toBeGreaterThan(10);
    } finally {
      turns.mockRestore();
    }
  });
});
