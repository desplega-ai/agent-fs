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
    const t = Date.parse(String(iso));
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
      const t = Date.parse(String(resolveSinceDuration(input)));
      expect(Math.abs(now - ms - t)).toBeLessThanOrEqual(1000);
    }
  });

  test("is case-insensitive and tolerates inner whitespace", () => {
    const a = Date.parse(String(resolveSinceDuration("1H")));
    const b = Date.parse(String(resolveSinceDuration("1 h")));
    expect(Number.isNaN(a)).toBe(false);
    expect(Number.isNaN(b)).toBe(false);
  });

  test("passes ISO timestamps through unchanged", () => {
    const iso = "2026-06-10T18:19:06.068Z";
    expect(resolveSinceDuration(iso)).toBe(iso);
  });

  test("passes date-only strings through unchanged and serializes epochs as numbers", () => {
    // A JSON string epoch is rejected by the recent schema; send a number.
    expect(resolveSinceDuration("1700000000000")).toBe(1700000000000);
    expect(resolveSinceDuration("2026-06-10")).toBe("2026-06-10");
    // ISO-8601 years stay dates; as numbers they would mean 2026 ms after 1970.
    expect(resolveSinceDuration("2026")).toBe("2026");
    expect(resolveSinceDuration("+002026")).toBe("+002026");
    expect(resolveSinceDuration(" 2026-06-10T18:19:06.068Z ")).toBe(
      "2026-06-10T18:19:06.068Z"
    );
  });

  test("rejects an out-of-range duration instead of throwing RangeError", () => {
    // `Date.now() - amount * unitMs` underflows the representable Date range,
    // so toISOString() used to throw RangeError uncaught and dump the bundle.
    expect(() => resolveSinceDuration("99999999w")).toThrow(
      /--since must be a duration .* or an ISO-8601 date/
    );
    expect(() => resolveSinceDuration("1" + "0".repeat(24) + "s")).toThrow(
      /--since must be a duration .* or an ISO-8601 date/
    );
  });

  test("rejects a near-miss duration with a hint naming the accepted forms", () => {
    for (const bad of ["90min", "1.5h", "2days", "1 h ago"]) {
      expect(() => resolveSinceDuration(bad)).toThrow(
        /--since must be a duration \(30s, 10m, 2h, 5d, 2w\) or an ISO-8601 date/
      );
    }
  });

  test("rejects a token the server could never coerce", () => {
    // `new Date("yesterday")` is an Invalid Date: this used to travel to the
    // server and come back as a bare "since: Invalid date" 400.
    expect(() => resolveSinceDuration("yesterday")).toThrow(/must be a duration/);
    expect(() => resolveSinceDuration("1y")).toThrow(/must be a duration/);
    expect(() => resolveSinceDuration("")).toThrow(/must be a duration/);
  });
});

describe("isParseableSince", () => {
  test("accepts ISO dates, date-only strings and finite epoch numbers", () => {
    for (const ok of ["2026-06-10T18:19:06.068Z", "2026-06-10", "1700000000000", "0"]) {
      expect(isParseableSince(ok)).toBe(true);
    }
  });

  test("rejects empty, non-numeric and out-of-range epochs", () => {
    for (const bad of ["", " ", "yesterday", "1y", "1h", "abc", "Infinity", "99999999999999999"]) {
      expect(isParseableSince(bad)).toBe(false);
    }
  });
});
