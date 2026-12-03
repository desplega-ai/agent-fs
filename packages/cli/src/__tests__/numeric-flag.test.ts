import { describe, test, expect, spyOn } from "bun:test";
import { parseNumericFlag, parseNumericFlagOrExit } from "../commands/ops.js";

/**
 * Numeric CLI flags (`--limit`, `--expires-in`, ...) used to go through a bare
 * `parseInt`: "abc" became NaN, which serializes to `null` on the wire — for
 * `share-create --expires-in` that meant a typo silently created a never-
 * expiring public link — and "2x" was silently truncated to 2. The strict
 * parser must accept whole decimal integers only and reject everything else.
 */
describe("parseNumericFlag", () => {
  test("accepts plain integers", () => {
    expect(parseNumericFlag("5")).toBe(5);
    expect(parseNumericFlag("0")).toBe(0);
    expect(parseNumericFlag("3600")).toBe(3600);
  });

  test("accepts an explicit sign and surrounding whitespace", () => {
    expect(parseNumericFlag(" 7 ")).toBe(7);
    expect(parseNumericFlag("+3")).toBe(3);
    expect(parseNumericFlag("-2")).toBe(-2);
  });

  test("rejects non-numeric input (previously NaN → null on the wire)", () => {
    expect(parseNumericFlag("abc")).toBe(null);
    expect(parseNumericFlag("")).toBe(null);
    expect(parseNumericFlag("never")).toBe(null);
    expect(parseNumericFlag("1.5")).toBe(null);
  });

  test("rejects trailing garbage (previously silently truncated)", () => {
    expect(parseNumericFlag("2x")).toBe(null);
    expect(parseNumericFlag("3600s")).toBe(null);
    expect(parseNumericFlag("12 34")).toBe(null);
  });

  test("accepts the largest safe integer", () => {
    expect(parseNumericFlag("9007199254740991")).toBe(9007199254740991);
    expect(parseNumericFlag("-9007199254740991")).toBe(-9007199254740991);
  });

  test("rejects values beyond the safe range (Infinity/rounding → corrupt request)", () => {
    expect(parseNumericFlag("9007199254740992")).toBe(null);
    expect(parseNumericFlag("9007199254740993")).toBe(null);
    expect(parseNumericFlag("9".repeat(400))).toBe(null);
    expect(parseNumericFlag("-9007199254740993")).toBe(null);
  });
});

/**
 * `comment` and `sql` own their argument parsing and used a bare `parseInt`,
 * so `--limit abc` reached the server as `null` (a schema error that never
 * names the flag) and `--limit 2x` was silently read as 2. The shared
 * `parseNumericFlagOrExit` must reject both before any request is sent.
 */
describe("parseNumericFlagOrExit", () => {
  test("returns the parsed integer for valid input", () => {
    expect(parseNumericFlagOrExit("5", "limit")).toBe(5);
    expect(parseNumericFlagOrExit(" 7 ", "line")).toBe(7);
    expect(parseNumericFlagOrExit("-2", "offset")).toBe(-2);
    expect(parseNumericFlagOrExit("0", "max-rows")).toBe(0);
  });

  test("rejects a typo with a one-line error naming the flag, before any request", () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    try {
      expect(() => parseNumericFlagOrExit("abc", "limit")).toThrow("exit 1");
      expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toBe(
        'Error: --limit expects an integer, got "abc"'
      );
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  test("rejects trailing garbage that bare parseInt silently truncated", () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    try {
      expect(() => parseNumericFlagOrExit("2x", "max-rows")).toThrow("exit 1");
      expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toBe(
        'Error: --max-rows expects an integer, got "2x"'
      );
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  test("rejects a non-finite duration-shaped value instead of reaching the server", () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    try {
      expect(() => parseNumericFlagOrExit("3600s", "expires-in")).toThrow("exit 1");
      expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toBe(
        'Error: --expires-in expects an integer, got "3600s"'
      );
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });
});
