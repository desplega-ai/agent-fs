import { describe, test, expect } from "bun:test";
import { structuredPatch } from "diff";
import { dispatchOp } from "../index.js";
import { diff } from "../diff.js";
import { commentAdd, commentList, commentGet } from "../comment.js";
import { createTestContext } from "../../test-utils.js";

describe("diff line numbers", () => {
  test("changes carry oldLine/newLine so callers can remap line ranges", async () => {
    const { ctx } = await createTestContext({ versioningEnabled: true });
    const v1 = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    await dispatchOp(ctx, "write", { path: "/lines.txt", content: v1 });
    // Insert two lines above "c" and drop "h".
    const v2 = ["a", "b", "new1", "new2", "c", "d", "e", "f", "g", "i", "j"].join("\n");
    await dispatchOp(ctx, "write", { path: "/lines.txt", content: v2 });

    const result = await diff(ctx, { path: "/lines.txt", v1: 1, v2: 2 });
    const byType = (t: string) => result.changes.filter((c) => c.type === t);

    expect(byType("add").map((c) => [c.content, c.newLine])).toEqual([["new1", 3], ["new2", 4]]);
    expect(byType("remove").map((c) => [c.content, c.oldLine])).toEqual([["h", 8]]);
    const c = result.changes.find((ch) => ch.type === "context" && ch.content === "c");
    expect([c?.oldLine, c?.newLine]).toEqual([3, 5]);
    // The "\ No newline at end of file" marker stays a line-less context entry.
    for (const ch of byType("context").filter((ch) => !ch.content.startsWith(" No newline"))) {
      expect(ch.oldLine).toBeGreaterThan(0);
      expect(ch.newLine).toBeGreaterThan(0);
    }
  });
});

const { ctx } = await createTestContext({ versioningEnabled: true });

describe("diff of two versions", () => {
  let files = 0;
  async function diffOf(before: string, after: string) {
    const path = `/d${files++}.txt`;
    await dispatchOp(ctx, "write", { path, content: before });
    await dispatchOp(ctx, "write", { path, content: after });
    return (await diff(ctx, { path, v1: 1, v2: 2 })).changes;
  }

  test("is as short as the diff library's, keeps its context lines, and turns v1 into v2", async () => {
    let seed = 1;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let round = 0; round < 60; round++) {
      // Few distinct lines give many repeats and moves; many give unique lines.
      const words = [2, 6, 200][round % 3];
      const text = () => Array.from({ length: 1 + random(30) }, () => `w${random(words)}`).join("\n") + (random(3) ? "\n" : "");
      const before = text();
      const after = round % 2 ? text() : before.replace(/w\d+/g, (word) => (random(6) ? word : `w${random(words)}`));
      const changes = await diffOf(before, after);
      const label = JSON.stringify([before, after]);

      const lines = structuredPatch("f", "f", before, after).hunks.flatMap((hunk) => hunk.lines);
      const count = (type: string) => changes.filter((change) => change.type === type).length;
      expect([label, count("add"), count("remove")]).toEqual([
        label,
        lines.filter((line) => line.startsWith("+")).length,
        lines.filter((line) => line.startsWith("-")).length,
      ]);

      const removed = new Set(changes.filter((change) => change.type === "remove").map((change) => change.oldLine));
      const result = before.split("\n").filter((_, index) => !removed.has(index + 1));
      for (const change of changes) {
        if (change.type === "add") result.splice(change.newLine! - 1, 0, change.content);
        if (change.type === "context" && change.oldLine) {
          expect(before.split("\n")[change.oldLine - 1]).toBe(change.content);
          expect(after.split("\n")[change.newLine! - 1]).toBe(change.content);
        }
      }
      expect(result.join("\n").trimEnd()).toBe(after.trimEnd());
    }
  });

  test("keeps 4 unchanged lines around each change and joins changes that are close", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `l${i + 1}`);
    const edited = lines.map((line, i) => ([9, 18, 30].includes(i) ? `${line}!` : line));
    const changes = await diffOf(lines.join("\n") + "\n", edited.join("\n") + "\n");
    const context = changes.filter((change) => change.type === "context").map((change) => change.oldLine);
    expect(context).toEqual([6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 20, 21, 22, 23, 27, 28, 29, 30, 32, 33, 34, 35]);
  });

  test("a rewritten column of 5,000 lines does not take a quadratic search", async () => {
    const csv = (factor: number) => Array.from({ length: 5000 }, (_, i) => `${i},name-${i},${i * factor}\n`).join("");
    const changes = await diffOf(csv(3), csv(7));
    // Line 1 is `0,name-0,0` in both.
    expect(changes.filter((change) => change.type === "remove")).toHaveLength(4999);
    expect(changes.filter((change) => change.type === "add")).toHaveLength(4999);
  });
});

describe("diff source", () => {
  test("content path reports source=content", async () => {
    const { ctx } = await createTestContext({ versioningEnabled: true });
    await dispatchOp(ctx, "write", { path: "/s.txt", content: "alpha" });
    await dispatchOp(ctx, "write", { path: "/s.txt", content: "beta" });

    const result = await diff(ctx, { path: "/s.txt", v1: 1, v2: 2 });
    expect(result.source).toBe("content");
    expect(result.changes.length).toBeGreaterThan(0);
  });

  test("write pair without versioning reports none, not a clean diff", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/w.txt", content: "alpha" });
    await dispatchOp(ctx, "write", { path: "/w.txt", content: "beta" });

    const result = await diff(ctx, { path: "/w.txt", v1: 1, v2: 2 });
    expect(result.source).toBe("none");
    expect(result.changes).toEqual([]);
  });

  test("write pair whose content fetch throws reports none", async () => {
    const { ctx, s3 } = await createTestContext({ versioningEnabled: true });
    await dispatchOp(ctx, "write", { path: "/f.txt", content: "alpha" });
    await dispatchOp(ctx, "write", { path: "/f.txt", content: "beta" });
    s3.getObject = async () => {
      throw new Error("NoSuchVersion");
    };

    const result = await diff(ctx, { path: "/f.txt", v1: 1, v2: 2 });
    expect(result.source).toBe("none");
    expect(result.changes).toEqual([]);
  });

  test("edit without versioning reports the stored summary", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/e.txt", content: "alpha" });
    await dispatchOp(ctx, "edit", { path: "/e.txt", old_string: "alpha", new_string: "beta" });

    const result = await diff(ctx, { path: "/e.txt", v1: 1, v2: 2 });
    expect(result.source).toBe("summary");
    expect(result.changes.map((c) => [c.type, c.content])).toEqual([
      ["remove", "alpha"],
      ["add", "beta"],
    ]);
  });
});

describe("comment quote anchors", () => {
  test("stores the quote and reports the anchor version number", async () => {
    const { ctx } = await createTestContext({ versioningEnabled: true });
    await dispatchOp(ctx, "write", { path: "/doc.md", content: "one\ntwo\nthree" });
    await dispatchOp(ctx, "write", { path: "/doc.md", content: "one\ntwo\nthree\nfour" });

    const added = await commentAdd(ctx, {
      path: "/doc.md",
      body: "anchored",
      lineStart: 2,
      lineEnd: 2,
      quotedContent: "two",
      quote: { exact: "two", prefix: "one\n", suffix: "\nthree" },
    });
    expect(added.quote).toEqual({ exact: "two", prefix: "one\n", suffix: "\nthree" });

    const { comments } = await commentList(ctx, { path: "/doc.md" });
    expect(comments[0].quote).toEqual({ exact: "two", prefix: "one\n", suffix: "\nthree" });
    expect(comments[0].fileVersion).toBe(2);
    expect(comments[0].fileVersionId).toBeGreaterThan(0);

    const { comment } = await commentGet(ctx, { id: added.id });
    expect(comment.quote?.exact).toBe("two");
    expect(comment.fileVersion).toBe(2);
  });

  test("comments without a quote keep today's shape", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/old.md", content: "x" });
    await dispatchOp(ctx, "comment-add", { path: "/old.md", body: "legacy", quotedContent: "x" });
    const { comments } = await commentList(ctx, { path: "/old.md" });
    expect(comments[0].quote).toBeUndefined();
    expect(comments[0].quotedContent).toBe("x");
  });

  test("caps stored quote lengths instead of rejecting", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/long.md", content: "x" });
    const added = await dispatchOp(ctx, "comment-add", {
      path: "/long.md",
      body: "long",
      quote: { exact: "e".repeat(5000), prefix: "p".repeat(100) + "END", suffix: "START" + "s".repeat(100) },
    }) as any;
    expect(added.quote.exact.length).toBe(4000);
    expect(added.quote.prefix.endsWith("END")).toBe(true);
    expect(added.quote.prefix.length).toBe(64);
    expect(added.quote.suffix.startsWith("START")).toBe(true);
    expect(added.quote.suffix.length).toBe(64);
  });
});
