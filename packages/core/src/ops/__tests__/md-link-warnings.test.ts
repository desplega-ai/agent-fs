import { describe, test, expect, spyOn } from "bun:test";
import { write, writeRaw } from "../write.js";
import { rm } from "../rm.js";
import { extractMarkdownLinkTargets, resolveLinkTarget, MAX_LINK_TARGETS } from "../md-links.js";
import { createTestContext } from "../../test-utils.js";

const REPORT = "/reports/2026-10-11-check.md";

describe("write: markdown link warnings", () => {
  test("a correct relative link gives no warning and no field", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/reports/check/shot.png", content: "png" });

    const result = await write(ctx, { path: REPORT, content: "![shot](check/shot.png)\n" });

    expect(result.version).toBe(1);
    expect("warnings" in result).toBe(false);
  });

  test("the incident's wrong-prefix link warns with the resolved path", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/reports/check/shot.png", content: "png" });

    const result = await write(ctx, { path: REPORT, content: "![shot](reports/check/shot.png)\n" });

    expect(result.version).toBe(1);
    expect(result.warnings).toEqual([
      {
        link: "reports/check/shot.png",
        resolvedPath: "/reports/reports/check/shot.png",
        message: "Link target not found at write time: reports/check/shot.png resolves to /reports/reports/check/shot.png",
      },
    ]);
  });

  test("a leading slash resolves from the drive root", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/reports/check/shot.png", content: "png" });

    const result = await write(ctx, {
      path: REPORT,
      content: "![a](/reports/check/shot.png) ![b](/check/shot.png)\n",
    });

    expect(result.warnings?.map((w) => w.resolvedPath)).toEqual(["/check/shot.png"]);
  });

  test("external URLs, anchors, and code are ignored", async () => {
    const { ctx } = await createTestContext();
    const content = [
      "[site](https://example.com/a.md) [mail](mailto:x@example.com) [cdn](//cdn.example.com/x.png)",
      "![inline](data:image/png;base64,AAAA) [top](#heading)",
      "`[code](missing-inline.md)`",
      "```",
      "![fenced](missing-fenced.png)",
      "```",
    ].join("\n");

    const result = await write(ctx, { path: REPORT, content });

    expect(result.warnings).toBeUndefined();
  });

  test("a link to the file itself, a folder, or with query and fragment resolves", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/reports/check/my shot.png", content: "png" });

    const result = await write(ctx, {
      path: REPORT,
      content: "[self](./2026-10-11-check.md#x) [dir](check/) ![s](check/my%20shot.png?v=2#frag) [up](../reports/check)\n",
    });

    expect(result.warnings).toBeUndefined();
  });

  test("a deleted target warns", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/reports/gone.png", content: "png" });
    await rm(ctx, { path: "/reports/gone.png" });

    const result = await write(ctx, { path: REPORT, content: "![g](gone.png)\n" });

    expect(result.warnings?.map((w) => w.resolvedPath)).toEqual(["/reports/gone.png"]);
  });

  test("non-markdown files are not scanned", async () => {
    const { ctx } = await createTestContext();

    const result = await write(ctx, { path: "/reports/notes.txt", content: "![x](missing.png)\n" });

    expect(result.warnings).toBeUndefined();
  });

  test("the raw byte path warns too", async () => {
    const { ctx } = await createTestContext();

    const result = await writeRaw(ctx, {
      path: REPORT,
      bytes: new TextEncoder().encode("![x](missing.png)\n"),
    });

    expect(result.warnings?.map((w) => w.resolvedPath)).toEqual(["/reports/missing.png"]);
  });

  test("each unique target is checked once, capped", async () => {
    const { ctx } = await createTestContext();
    const links = Array.from({ length: MAX_LINK_TARGETS + 10 }, (_, i) => `[l](m${i}.md) [again](m${i}.md)`);

    const result = await write(ctx, { path: REPORT, content: links.join("\n") });

    expect(result.warnings).toHaveLength(MAX_LINK_TARGETS);
  });

  test("a target that repeats is decoded once, and the warning names its first link", async () => {
    const { ctx } = await createTestContext();
    const links = Array.from({ length: 1_000 }, (_, i) => `[l](50%.md?v=${i}) [again](50%.md#part-${i})`);
    const decode = spyOn(globalThis, "decodeURIComponent");
    try {
      const result = await write(ctx, { path: REPORT, content: `${links.join("\n")}\n[top](#50%.md) [other](51%.md)` });
      expect(result.warnings?.map((w) => [w.link, w.resolvedPath])).toEqual([
        ["50%.md?v=0", "/reports/50%.md"],
        ["51%.md", "/reports/51%.md"],
      ]);
      expect(decode).toHaveBeenCalledTimes(2);
    } finally {
      decode.mockRestore();
    }
  });
});

describe("markdown link extraction", () => {
  test("finds inline, image, reference and html img targets", () => {
    const md = [
      "[a](a.md \"title\") ![b](<b c.png>) [![badge](badge.svg)](link.md)",
      "[ref]: ref.md",
      "[^note]: not a link",
      '<img alt="x" src="img.png">',
    ].join("\n");

    expect(extractMarkdownLinkTargets(md)).toEqual(["a.md", "b c.png", "badge.svg", "link.md", "ref.md", "img.png"]);
  });

  test("links inside HTML comments are ignored", () => {
    // One-line comment; a real missing link next to a comment still counts.
    expect(extractMarkdownLinkTargets("[gone](gone.md) <!-- [old](draft.md) -->")).toEqual(["gone.md"]);
    // Multi-line comment, including an image and an <img> tag.
    expect(
      extractMarkdownLinkTargets('<!--\n![chart](chart-old.png)\n<img src="old.png">\n-->\n[real](real.md)')
    ).toEqual(["real.md"]);
    // An unclosed comment drops the rest of the document without throwing.
    expect(extractMarkdownLinkTargets("[real](real.md)\n<!-- [old](draft.md)")).toEqual(["real.md"]);
    // A comment marker inside code does not start a comment.
    expect(extractMarkdownLinkTargets("`<!--` [gone](gone.md) -->")).toEqual(["gone.md"]);
    expect(extractMarkdownLinkTargets("```\n<!-- [old](draft.md) -->\n```\n[gone](gone.md)")).toEqual(["gone.md"]);
  });

  test("resolves relative, rooted and dot segments, skips external", () => {
    expect(resolveLinkTarget("/a/b/doc.md", "../x.md")).toBe("/a/x.md");
    expect(resolveLinkTarget("/a/b/doc.md", "./x.md")).toBe("/a/b/x.md");
    expect(resolveLinkTarget("/a/b/doc.md", "/x.md")).toBe("/x.md");
    expect(resolveLinkTarget("/doc.md", "../../x.md")).toBe("/x.md");
    expect(resolveLinkTarget("/doc.md", "HTTPS://x.com")).toBeNull();
    expect(resolveLinkTarget("/doc.md", "#top")).toBeNull();
    expect(resolveLinkTarget("/doc.md", "?q=1")).toBeNull();
  });
});

describe("markdown link extraction on large input", () => {
  // A linear scan of 100k characters takes about a millisecond; the budget
  // leaves room for slow CI while catching quadratic scans (seconds).
  const N = 100_000;
  const BUDGET_MS = 500;
  const timed = (fn: () => unknown) => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };

  test("plain prose of the same size is fast", () => {
    expect(timed(() => extractMarkdownLinkTargets("a".repeat(N)))).toBeLessThan(BUDGET_MS);
  });

  test.each([
    ["a long backtick run after other text", "x" + "`".repeat(N)],
    ["many unclosed <img tags", "<img ".repeat(N / 5)],
    ["many unclosed angle-bracket destinations", "](<".repeat(N / 3)],
    ["many HTML comments on one line", "<!-->".repeat(2 * N)],
  ])("%s is scanned in linear time", (_, md) => {
    expect(timed(() => extractMarkdownLinkTargets(md))).toBeLessThan(BUDGET_MS);
  });

  test("a markdown write with a long backtick run returns promptly", async () => {
    const { ctx } = await createTestContext();
    const start = performance.now();
    const result = await write(ctx, { path: REPORT, content: "x" + "`".repeat(N) });
    expect(performance.now() - start).toBeLessThan(BUDGET_MS * 2);
    expect(result.version).toBe(1);
  });

  test("line breaks inside and between HTML comments keep their place", () => {
    const md = "<!-- a --> <!-- b\n--> c\n\n<!-- d --><!-- e\n\n-->[one]: one.md\nx <!-- f -->[no]: no.md\n<!-- g -->[two]: two.md";
    expect(extractMarkdownLinkTargets(md)).toEqual(["one.md", "two.md"]);
  });

  test("code spans close only on a run of the same length", () => {
    const md = '[a](x.md) `[b](code.md)` <img alt="i" src="pic.png"> ``[c](`y`.md)`` ```[d](z.md)`` [e](e.md)';
    expect(extractMarkdownLinkTargets(md)).toEqual(["x.md", "z.md", "e.md", "pic.png"]);
  });
});
