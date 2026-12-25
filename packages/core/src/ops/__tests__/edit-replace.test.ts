import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { replaceOnce } from "../edit.js";
import { dispatchOp } from "../index.js";

/** What `edit` did before it searched bytes. */
function byString(text: string, search: string, replacement: string) {
  const occurrences = text.split(search).length - 1;
  return { occurrences, replaced: occurrences === 1 ? text.replace(search, () => replacement) : text };
}

/** Repeatable random numbers (mulberry32). */
function random(seed: number): (below: number) => number {
  return (below) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

describe("replaceOnce", () => {
  test("gives the same count and text as split and replace", () => {
    const next = random(1);
    // Characters of 1 to 4 bytes, U+FFFD, a BOM and two that share their first bytes.
    const letters = ["a", "b", "\n", "é", "è", "€", "\ufffd", "\ufeff", "😀", "😁"];
    const word = (max: number) => Array.from({ length: next(max + 1) }, () => letters[next(letters.length)]).join("");
    const seen = new Map<number, number>();
    for (let i = 0; i < 20_000; i++) {
      const text = word(12);
      const search = word(2) || "a";
      const replacement = ["$&", "$$", "", "\ud83d", "é"][next(5)];
      const got = replaceOnce(text, search, replacement);
      expect(got).toEqual(byString(text, search, replacement));
      const bucket = Math.min(got.occurrences, 2);
      seen.set(bucket, (seen.get(bucket) ?? 0) + 1);
    }
    for (const bucket of [0, 1, 2]) expect(seen.get(bucket)).toBeGreaterThan(1_000);
  });

  test("half an emoji matches neither an emoji nor a replacement character", () => {
    expect(replaceOnce("😀 \ufffd", "\ud83d", "x")).toEqual({ occurrences: 0, replaced: "😀 \ufffd" });
  });
});

test("a large old_string that differs in the middle does not block the server", async () => {
  const { ctx } = await createTestContext();
  const half = "-".repeat(25_000);
  await dispatchOp(ctx, "write", { path: "/rules.txt", content: "-".repeat(100_000) });
  const started = performance.now();
  const run = dispatchOp(ctx, "edit", { path: "/rules.txt", old_string: `${half}x${half}`, new_string: "y" });
  await expect(run).rejects.toThrow("old_string not found in /rules.txt");
  // 1.4 s or more with a string search, under 1 ms with a byte search.
  expect(performance.now() - started).toBeLessThan(700);
});
