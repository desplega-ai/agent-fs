import { describe, expect, test } from "bun:test";
import { parseRange } from "../http-range.js";

describe("parseRange", () => {
  test("spaces are allowed around the unit and both numbers", () => {
    expect(parseRange(" Bytes = 1 - 3 ", 10)).toEqual({ start: 1, end: 3 });
    expect(parseRange("bytes=\t4\t-\t", 10)).toEqual({ start: 4, end: 9 });
    expect(parseRange("bytes= - 2 ", 10)).toEqual({ start: 8, end: 9 });
  });

  test("a zero is a number, not a missing one", () => {
    expect(parseRange("bytes=0-", 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=0-0", 10)).toEqual({ start: 0, end: 0 });
    expect(parseRange("bytes=-0", 10)).toBe("unsatisfiable");
  });

  test("anything else is ignored", () => {
    for (const header of ["bytes=-", "bytes= - ", "bytes=1 2-3", "bytes=1-2,4-5", "bytes=1-2x", "lines=1-2"]) {
      expect(parseRange(header, 10)).toBeNull();
    }
  });

  test("a long run of spaces costs linear time", () => {
    const started = performance.now();
    expect(parseRange(`bytes=1-${" ".repeat(40_000)}x`, 10)).toBeNull();
    expect(parseRange(`bytes=${" ".repeat(40_000)}x`, 10)).toBeNull();
    expect(performance.now() - started).toBeLessThan(250);
  });
});
