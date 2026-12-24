import { describe, expect, test } from "bun:test";
import { compare, median, percentile } from "./stats.js";

/** `rounds` daemons of 20 calls around `ms`: each daemon is up to 3% off for its whole life, each call up to 20%. */
function fake(ms: number, seed: number, rounds = 5): number[][] {
  let state = seed;
  const noise = (width: number) => 1 + width * (((state = (state * 48_271) % 2_147_483_647) / 2_147_483_647) * 2 - 1);
  return Array.from({ length: rounds }, () => {
    const daemon = noise(0.03);
    return Array.from({ length: 20 }, () => ms * daemon * noise(0.2));
  });
}

describe("percentile and median", () => {
  test("take the nearest rank and the middle", () => {
    const values = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect([percentile(values, 0.5), percentile(values, 0.95), percentile(values, 0.99)]).toEqual([50, 95, 99]);
    expect([median([3, 1, 2]), median([4, 1, 2, 3])]).toEqual([2, 2.5]);
  });
});

describe("compare", () => {
  test("stays silent on 200 pairs of equal runs", () => {
    const alarms = Array.from({ length: 200 }, (_, i) => compare(fake(2, 1 + i), fake(2, 5_000 + i), 99.9)).filter((c) => c.changed);
    expect(alarms).toHaveLength(0);
  });

  test("finds 30% more time, and 30% less", () => {
    expect(compare(fake(2, 1), fake(2.6, 2), 99)).toMatchObject({ changed: true, ratio: expect.closeTo(1.3, 1) });
    expect(compare(fake(2.6, 1), fake(2, 2), 99)).toMatchObject({ changed: true, ratio: expect.closeTo(0.77, 1) });
  });

  test("ignores a difference that one round out of five shows", () => {
    const change = fake(2, 2);
    change[3] = change[3].map((ms) => ms * 3);
    expect(compare(fake(2, 1), change, 99).changed).toBe(false);
  });

  test("ignores a sure difference below 5%", () => {
    const base = Array.from({ length: 5 }, () => [100, 100, 100]);
    expect(compare(base, base.map((round) => round.map((ms) => ms * 1.03)), 99).changed).toBe(false);
  });

  test("needs 3 rounds", () => {
    expect(() => compare([[1], [1]], [[1], [1]], 99)).toThrow("at least 3 rounds");
  });
});
