import { describe, test, expect } from "bun:test";
import { plainSnippet, escapeSnippetText } from "@/storage";
import { createTestContext } from "../../test-utils.js";

describe("FTS indexing", () => {
  test("indexFile makes content searchable", async () => {
    const { db, driveId } = await createTestContext();

    await db.search.putDocument({
      path: "/hello.txt",
      driveId,
      content: "The quick brown fox jumps over the lazy dog",
    });

    const results = await db.search.keywordSearch({ pattern: "quick brown", driveId });
    expect(results.length).toBe(1);
    expect(results[0].path).toBe("/hello.txt");
  });

  test("indexFile upserts on same path", async () => {
    const { db, driveId } = await createTestContext();

    await db.search.putDocument({ path: "/a.txt", driveId, content: "old content alpha" });
    await db.search.putDocument({ path: "/a.txt", driveId, content: "new content beta" });

    // Old content should not match
    const oldResults = await db.search.keywordSearch({ pattern: "alpha", driveId });
    expect(oldResults.length).toBe(0);

    // New content should match
    const newResults = await db.search.keywordSearch({ pattern: "beta", driveId });
    expect(newResults.length).toBe(1);
  });

  test("removeFromIndex removes content", async () => {
    const { db, driveId } = await createTestContext();

    await db.search.putDocument({ path: "/rm.txt", driveId, content: "removable content gamma" });

    const before = await db.search.keywordSearch({ pattern: "gamma", driveId });
    expect(before.length).toBe(1);

    await db.search.deleteDocument({ path: "/rm.txt", driveId });

    const after = await db.search.keywordSearch({ pattern: "gamma", driveId });
    expect(after.length).toBe(0);
  });

  test("ftsQuery scoped to driveId", async () => {
    const { db, driveId } = await createTestContext();
    const otherDriveId = "other-drive-id";

    await db.search.putDocument({ path: "/scoped.txt", driveId, content: "scoped content delta" });

    const correct = await db.search.keywordSearch({ pattern: "delta", driveId });
    expect(correct.length).toBe(1);

    const wrong = await db.search.keywordSearch({ pattern: "delta", driveId: otherDriveId });
    expect(wrong.length).toBe(0);
  });

  test("ftsQuery with pathPrefix filters by path", async () => {
    const { db, driveId } = await createTestContext();

    await db.search.putDocument({ path: "/docs/a.txt", driveId, content: "hello epsilon" });
    await db.search.putDocument({ path: "/src/b.txt", driveId, content: "hello epsilon" });

    const all = await db.search.keywordSearch({ pattern: "epsilon", driveId });
    expect(all.length).toBe(2);

    const docsOnly = await db.search.keywordSearch({
      pattern: "epsilon",
      driveId,
      pathPrefix: "/docs/",
    });
    expect(docsOnly.length).toBe(1);
    expect(docsOnly[0].path).toBe("/docs/a.txt");
  });

  test("ftsQuery returns snippet with highlights", async () => {
    const { db, driveId } = await createTestContext();

    await db.search.putDocument({
      path: "/snip.txt",
      driveId,
      content: "This document contains important information about testing",
    });

    const results = await db.search.keywordSearch({ pattern: "important", driveId });
    expect(results.length).toBe(1);
    expect(results[0].snippet).toContain("<b>");
    expect(results[0].snippet).toContain("</b>");
  });

  test("ftsQuery returns results ordered by rank", async () => {
    const { db, driveId } = await createTestContext();

    await db.search.putDocument({
      path: "/low.txt",
      driveId,
      content: "This has one mention of the keyword zeta in a long paragraph of other text that dilutes relevance",
    });
    await db.search.putDocument({
      path: "/high.txt",
      driveId,
      content: "zeta zeta zeta zeta zeta",
    });

    const results = await db.search.keywordSearch({ pattern: "zeta", driveId });
    expect(results.length).toBe(2);
    // rank is negative in FTS5 (more negative = better), so first result should be better match
    expect(results[0].rank).toBeLessThanOrEqual(results[1].rank);
  });
});

describe("FTS on large documents", () => {
  test("a document with many hits of a common term returns quickly, with a snippet", async () => {
    const { db, driveId } = await createTestContext();
    // 200k hits: FTS5 snippet() on this row alone runs for minutes.
    const rows = Array.from({ length: 200_000 }, (_, i) => `row${i},agent,value`);
    await db.search.putDocument({ path: "/big.csv", driveId, content: rows.join("\n") });
    await db.search.putDocument({ path: "/small.md", driveId, content: "the agent runs here" });

    const started = performance.now();
    const results = await db.search.keywordSearch({ pattern: "agent", driveId });
    expect(performance.now() - started).toBeLessThan(2000);

    const big = results.find((r) => r.path === "/big.csv")!;
    expect(big.snippet).toContain("<b>agent</b>");
    expect(big.snippet.length).toBeLessThan(400);
    expect(results.find((r) => r.path === "/small.md")!.snippet).toBe("the <b>agent</b> runs here");
  });

  test("matches content only, not the path", async () => {
    const { db, driveId } = await createTestContext();
    await db.search.putDocument({ path: "/omega/notes.txt", driveId, content: "nothing to see" });
    expect(await db.search.keywordSearch({ pattern: "omega", driveId })).toEqual([]);
  });

  test("returns at most 50 results, best rank first", async () => {
    const { db, driveId } = await createTestContext();
    for (let i = 0; i < 60; i++) {
      await db.search.putDocument({ path: `/f${i}.txt`, driveId, content: `kappa ${"filler ".repeat(i)}` });
    }
    const results = await db.search.keywordSearch({ pattern: "kappa", driveId });
    expect(results.length).toBe(50);
    expect(results[0].path).toBe("/f0.txt");
    for (let i = 1; i < results.length; i++) expect(results[i - 1].rank).toBeLessThanOrEqual(results[i].rank);
  });
});

describe("plainSnippet", () => {
  test("windows the first match and marks every match in the window", () => {
    const content = `${"lead ".repeat(100)}Agent and agents, agent.${" tail".repeat(100)}`;
    const s = plainSnippet(content, '"agent"');
    expect(s.startsWith("...")).toBe(true);
    expect(s.endsWith("...")).toBe(true);
    expect(s).toContain("<b>Agent</b> and agents, <b>agent</b>.");
  });

  test("handles prefixes, operators and column filters", () => {
    expect(plainSnippet("alpha beta gamma", "content: bet* OR NOT zeta")).toBe("alpha <b>beta</b> gamma");
    expect(plainSnippet("alpha beta gamma", "(alpha AND gamma)")).toBe("<b>alpha</b> beta <b>gamma</b>");
  });

  test("falls back to the start of the document when no term is found", () => {
    expect(plainSnippet("plain text here", "zzz")).toBe("plain text here");
  });

  test("escapes document text, including text that matches a term", () => {
    expect(plainSnippet(`a <i>amp</i> & "b"`, "amp")).toBe("a &lt;i&gt;<b>amp</b>&lt;/i&gt; &amp; &quot;b&quot;");
  });
});

describe("escapeSnippetText", () => {
  test("escapes markup and drops highlight control characters", () => {
    expect(escapeSnippetText(`<b>x</b> & 'y'\u0002`)).toBe("&lt;b&gt;x&lt;/b&gt; &amp; &#39;y&#39;");
  });
});

// In SQLite's ranked statement FTS5 fails on the first ("malformed") and leaves out a highlight of the second.
const nested: [string, [string, string][], Record<string, string>][] = [
  ["NEAR(beta beta, 2) OR alpha",
    [["/beta/1.md", "x"], ["/2.md", "beta x x beta gamma"], ["/beta/3.md", "x alpha"]],
    { "/2.md": "<b>beta</b> x x <b>beta</b> gamma", "/beta/3.md": "x <b>alpha</b>" }],
  ["((alpha OR ^beta) AND gamma) OR beta",
    [["/alpha.md", "gamma alpha"], ["/gamma.md", "beta"], ["/x.md", "alpha beta gamma"]],
    { "/alpha.md": "<b>gamma</b> <b>alpha</b>", "/gamma.md": "<b>beta</b>", "/x.md": "<b>alpha</b> <b>beta</b> <b>gamma</b>" }],
];
test.each(nested)("highlights every match of %s", async (pattern, files, snippets) => {
  const { db, driveId } = await createTestContext();
  for (const [path, content] of files) await db.search.putDocument({ path, driveId, content });
  expect(Object.fromEntries((await db.search.keywordSearch({ pattern, driveId })).map((r) => [r.path, r.snippet]))).toEqual(snippets);
});
