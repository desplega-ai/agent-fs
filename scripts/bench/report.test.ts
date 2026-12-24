import { expect, test } from "bun:test";
import { compareReport, differences, type BenchResult, type OpResult } from "./report.js";

const rounds = (ms: number) => Array.from({ length: 5 }, (_, r) => [ms * (1 + r / 100), ms, ms]);
const op = (over: Partial<OpResult> = {}): OpResult => ({
  ms: rounds(10), serverMs: rounds(5), cpuMs: [4, 4.1, 4, 3.9, 4], opsPerSec: [], calls: Array(5).fill({ headObject: 1 }), ...over,
});
const result = (ops: Record<string, OpResult>, meta = {}): BenchResult => ({
  meta: {
    label: "x", sha: "x", date: "", bun: "1", cpu: "x", load: [1, 1], size: "small", files: 200, latencyMs: 0, rounds: 5,
    concurrency: 8, transports: "http", only: "", samples: "3/3", ...meta,
  },
  ops,
});
const changed = (over: Partial<OpResult>, base: Partial<OpResult> = {}) =>
  differences(result({ a: op(base) }), result({ a: op(over) }), 99.9);

test("a slower caller, a slower daemon, more CPU and another storage call each count as a change", () => {
  expect(changed({})).toEqual([]);
  // A CLI that starts slowly: the daemon does not notice.
  expect(changed({ ms: rounds(1_000) })).toEqual(["a time up"]);
  expect(changed({ serverMs: rounds(2) })).toEqual(["a daemon down"]);
  // Work moved to after the answer.
  expect(changed({ cpuMs: [8, 8.1, 8, 7.9, 8] })).toEqual(["a cpu up"]);
  expect(changed({ calls: Array(5).fill({ headObject: 1, getObject: 1 }) })).toEqual(["a storage calls"]);
});

test("a cache that expires in some rounds is not another storage call", () => {
  const calls = (perRound: number[]) => perRound.map((n) => ({ listObjects: n }));
  expect(changed({ calls: calls([0, 0.1, 0, 0, 0]) }, { calls: calls([0.3, 0, 0.1, 0.1, 0]) })).toEqual([]);
});

test("an op without requests has no daemon time and is judged by the caller's time", () => {
  const none = { serverMs: Array(5).fill([0, 0, 0]) };
  expect(changed(none, none)).toEqual([]);
  expect(changed({ ...none, ms: rounds(20) }, none)).toEqual(["a time up", "a daemon up"]);
});

test("the report lists confirmed changes, and names what was too noisy to judge", () => {
  const noisy = { serverMs: [[1], [9], [2], [7], [3]], cpuMs: [1, 9, 2, 7, 3] };
  const report = (confirmed: string[]) =>
    compareReport(result({ slow: op(), noisy: op() }), result({ slow: op({ serverMs: rounds(10) }), noisy: op(noisy) }), confirmed, 99);
  expect(report(["slow daemon up"])).toContain("1 of 2 ops differ");
  expect(report(["slow daemon up"])).toContain("**+100%**");
  expect(report([])).toMatch(/Too noisy to judge.*noisy \((over )?\+\d+%\)/);
  expect(report([])).toContain("No difference beyond the noise in 2 ops.");
});

test("results of different runs are refused", () => {
  expect(() => compareReport(result({ a: op() }), result({ a: op() }, { size: "large" }), [], 99)).toThrow("differ in size");
});
