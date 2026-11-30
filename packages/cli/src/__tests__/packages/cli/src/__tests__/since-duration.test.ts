import { describe, test, expect } from "bun:test";
import { resolveSinceDuration, isParseableSince } from "../commands/ops.js";

/**
 * `agent-fs recent --since <duration>` advertises a relative shorthand (1h, 24h,
 * 7d). The server coerces `since` to a Date, so `new Date("1h")` is invalid and
 * the request 400s. resolveSinceDuration() translates the shorthand to an
 * absolute ISO timestamp client-side while leaving real dates untouched.
 */
describe("resolveSinceDuration", () => {
  test("translates hour shorthand to an ISO timestamp ~that long ago", () => {
    const before = Date.now();
    const iso = resolveSinceDuration("1h");
    const after = Date.now();
    const t = Date.parse(iso);
    expect(Number.isNaN(t)).toBe(false);
    // Should be roughly one hour before now (allow slop for the two Date.now calls).
    expect(after - 3_600_000 - t).toBeGreaterThanOrEqual(-5);
    expect(before - 3_600_000 - t).toBeLessThanOrEqual(5);
  });

  test("supports s/m/h/d/w units and a multi-digit amount", () => {
    const now = Date.now();
    const cases: Array<[string, number]> = [
      ["30s", 30_000],
      ["15m", 15 * 60_000],
      ["24h", 24 * 3_600_000],
      ["7d", 7 * 86_400_000],
      ["2w", 2 * 604_800_000],
    ];
    for (const [input, ms] of cases) {
      const t = Date.parse(resolveSinceDuration(input));
      expect(Math.abs(now - ms - t)).toBeLessThanOrEqual(1000);
    }
  });

  test("is case-insensitive and tolerates inner whitespace", () => {
    const a = Date.parse(resolveSinceDuration("1H"));
    const b = Date.parse(resolveSinceDuration("1 h"));
    expect(Number.isNaN(a)).toBe(false);
    expect(Number.isNaN(b)).toBe(false);
  });

  test("passes ISO timestamps through unchanged", () => {
    const iso = "2026-06-10T18:19:06.068Z";
    expect(resolveSinceDuration(iso)).toBe(iso);
  });

  test("passes date-only strings and epoch values through unchanged", () => {
    // `new Date("2026-06-10")` and `new Date(1700000000000)` are valid, so the
    // server's z.coerce.date() accepts them and they must not be rewritten.
    expect(resolveSinceDuration("1700000000000")).toBe("1700000000000");
    expect(resolveSinceDuration("2026-06-10")).toBe("2026-06-10");
  });

  test("rejects an out-of-range duration instead of throwing RangeError", () => {
    // `Date.now() - amount * unitMs` underflows the representable Date range,
    // so toISOString() used to throw RangeError uncaught and dump the bundle.
    expect(() => resolveSinceDuration("99999999w")).toThrow(
      "--since 99999999w is out of range"
    );
    // A digit string long enough that the product is Infinity.
    expect(() => resolveSinceDuration("1" + "0".repeat(24) + "s")).toThrow(/out of range/);
  });

  test("rejects a near-miss duration with a hint naming the accepted forms", () => {
    for (const bad of ["90min", "1.5h", "2days", "1 h ago"]) {
      expect(() => resolveSinceDuration(bad)).toThrow(
        /--since .* is not a valid duration or date; use a duration \(1h, 24h, 7d\) or an ISO-8601 date/
      );
    }
  });

  test("rejects a token the server could never coerce", () => {
    // `new Date("yesterday")` is an Invalid Date: this used to travel to the
    // server and come back as a bare "since: Invalid date" 400.
    expect(() => resolveSinceDuration("yesterday")).toThrow(/not a valid duration or date/);
    expect(() => resolveSinceDuration("1y")).toThrow(/not a valid duration or date/);
    expect(() => resolveSinceDuration("")).toThrow(/not a valid duration or date/);
  });
});

describe("isParseableSince", () => {
  test("accepts ISO dates, date-only strings and finite epoch numbers", () => {
    for (const ok of ["2026-06-10T18:19:06.068Z", "2026-06-10", "1700000000000", "0"]) {
      expect(isParseableSince(ok)).toBe(true);
    }
  });

  test("rejects empty, non-numeric and unparseable values", () => {
    for (const bad of ["", " ", "yesterday", "1y", "1h", "abc", "Infinity"]) {
      expect(isParseableSince(bad)).toBe(false);
    }
  });
});
