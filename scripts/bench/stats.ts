/** One number per call, one array per round. A round is one fresh daemon. */
export type Rounds = number[][];

export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Two-sided points of Student's t, by degrees of freedom from 1. */
const T = {
  99: [63.66, 9.92, 5.84, 4.6, 4.03, 3.71, 3.5, 3.36, 3.25, 3.17, 3.11, 3.05, 3.01, 2.98, 2.95, 2.92, 2.9, 2.88, 2.86, 2.85],
  99.9: [636.6, 31.6, 12.92, 8.61, 6.87, 5.96, 5.41, 5.04, 4.78, 4.59, 4.44, 4.32, 4.22, 4.14, 4.07, 4.02, 3.97, 3.92, 3.88, 3.85],
};
export type Level = keyof typeof T;

export interface Comparison {
  /** Change over base: 1.1 is 10% more. */
  ratio: number;
  low: number;
  high: number;
  changed: boolean;
}

/** Smaller differences are never reported, however certain. */
export const MIN_CHANGE = 0.05;

/**
 * Is `change` different from `base` beyond the noise?
 *
 * Calls are compared in pairs (same input, made one after the other), and each round gives one number: the median
 * ratio of its pairs. Two daemons of one commit differ by a few percent for their whole life, so the noise is the
 * spread between rounds.
 */
export function compare(base: Rounds, change: Rounds, level: Level): Comparison {
  const rounds = Math.min(base.length, change.length);
  if (rounds < 3) throw new Error("a comparison needs at least 3 rounds");
  const effects = Array.from({ length: rounds }, (_, r) => {
    const pairs = Math.min(base[r].length, change[r].length);
    return median(Array.from({ length: pairs }, (_, i) => Math.log(change[r][i] / base[r][i])));
  });
  const mean = effects.reduce((a, b) => a + b, 0) / rounds;
  const variance = effects.reduce((sum, e) => sum + (e - mean) ** 2, 0) / (rounds - 1);
  const margin = T[level][Math.min(rounds - 1, T[level].length) - 1] * Math.sqrt(variance / rounds);
  return {
    ratio: Math.exp(mean),
    low: Math.exp(mean - margin),
    high: Math.exp(mean + margin),
    changed: Math.abs(mean) > margin && Math.abs(mean) >= Math.log(1 + MIN_CHANGE),
  };
}
