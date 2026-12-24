import { compare, median, percentile, type Comparison, type Level, type Rounds } from "./stats.js";

export interface OpResult {
  /** What the caller waited, start to last byte. */
  ms: Rounds;
  /** What the daemon took to answer, without the wait for a free CPU. Steady on a busy machine. */
  serverMs: Rounds;
  /** CPU of the daemon and the CLI process per call, one value per round. Includes work done after the answer. */
  cpuMs: number[];
  opsPerSec: number[];
  /** Storage calls per call, by method, one entry per round. */
  calls: Record<string, number>[];
}

export interface BenchResult {
  meta: {
    label: string; sha: string; date: string; bun: string; cpu: string; load: number[];
    size: string; files: number; latencyMs: number; rounds: number; concurrency: number;
    transports: string; only: string; samples: string;
  };
  ops: Record<string, OpResult>;
}

const table = (header: string[], rows: string[][]) =>
  [header, header.map((_, i) => (i === 0 ? "---" : "--:")), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");

const ms = (v: number) => v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0);

function describe({ meta }: BenchResult): string {
  return `${meta.label} (${meta.sha}): ${meta.size} dataset, ${meta.files} files, ${meta.latencyMs} ms added per storage call, ` +
    `${meta.rounds} rounds, Bun ${meta.bun}, ${meta.cpu}, load ${meta.load.map((l) => l.toFixed(1)).join(" to ")}, ${meta.date}`;
}

const storageCalls = (op: OpResult) => median(op.calls.map((c) => Object.values(c).reduce((a, b) => a + b, 0)));

export function runReport(result: BenchResult): string {
  const rows = Object.entries(result.ops).map(([name, op]) => {
    const all = op.ms.flat();
    return [
      name, ms(percentile(all, 0.5)),
      // Below 20 samples the 95th percentile is just the slowest one, and below 100 the 99th is.
      all.length < 20 ? "" : ms(percentile(all, 0.95)),
      all.length < 100 ? "" : ms(percentile(all, 0.99)),
      ms(median(op.serverMs.flat())), ms(median(op.cpuMs)), op.opsPerSec.length ? median(op.opsPerSec).toFixed(0) : "", storageCalls(op).toFixed(1).replace(/\.0$/, ""), `${all.length}`,
    ];
  });
  return `${describe(result)}\n\n${table(
    ["op", "p50 ms", "p95 ms", "p99 ms", "daemon ms", "CPU ms", `ops/s at ${result.meta.concurrency} parallel`, "storage calls", "samples"], rows)}\n`;
}

const percent = (ratio: number) => `${ratio >= 1 ? "+" : ""}${((ratio - 1) * 100).toFixed(0)}%`;
const cell = (c: Comparison, confirmed: boolean) => (confirmed ? `**${percent(c.ratio)}** (${percent(c.low)} to ${percent(c.high)})` : "within noise");

function compareOp(a: OpResult, b: OpResult, level: Level) {
  const time = compare(a.ms, b.ms, level);
  // `agent-fs --version` sends no request, so it has no daemon time.
  const daemon = [a, b].every((op) => op.serverMs.flat().every((v) => v > 0)) ? compare(a.serverMs, b.serverMs, level) : time;
  const cpu = compare(a.cpuMs.map((v) => [v]), b.cpuMs.map((v) => [v]), level);
  // Storage calls have no noise, unless a cache with a time limit sits in front: then the rounds overlap.
  const [callsA, callsB] = [a, b].map((op) => op.calls.map((c) => Object.values(c).reduce((x, y) => x + y, 0)));
  const calls = Math.min(...callsA) > Math.max(...callsB) || Math.min(...callsB) > Math.max(...callsA);
  return { time, daemon, cpu, calls };
}

/** What differs, as `<op> <measure> <direction>`. */
export function differences(base: BenchResult, change: BenchResult, level: Level): string[] {
  return Object.keys(base.ops).filter((name) => name in change.ops).flatMap((name) => {
    const { calls, ...measures } = compareOp(base.ops[name], change.ops[name], level);
    return [
      ...Object.entries(measures).filter(([, c]) => c.changed).map(([measure, c]) => `${name} ${measure} ${c.ratio > 1 ? "up" : "down"}`),
      ...(calls ? [`${name} storage calls`] : []),
    ];
  });
}

/** An op is listed as unclear when a difference this big could hide in its noise. */
const UNCLEAR = 1.25;

/** `confirmed` holds the differences to report, from `differences`. */
export function compareReport(base: BenchResult, change: BenchResult, confirmed: string[], level: Level): string {
  for (const key of ["size", "latencyMs", "bun", "cpu", "transports", "only", "samples"] as const) {
    if (base.meta[key] !== change.meta[key]) throw new Error(`the two results differ in ${key}: ${base.meta[key]} and ${change.meta[key]}`);
  }
  const names = Object.keys(base.ops).filter((name) => name in change.ops);
  // Daemon time decides: CPU time does not see an op that only waits longer.
  const blind = names.map((name) => {
    const { daemon } = compareOp(base.ops[name], change.ops[name], level);
    return { name, ratio: daemon.high / daemon.ratio };
  });
  const ratios = blind.map(({ ratio }) => ratio);
  const rows = names.flatMap((name) => {
    const [a, b] = [base.ops[name], change.ops[name]];
    const { time, daemon, cpu } = compareOp(a, b, level);
    const has = (measure: string) => confirmed.some((d) => d.startsWith(`${name} ${measure}`));
    if (["time", "daemon", "cpu", "storage calls"].some(has)) {
      return [[
        name, ms(median(a.ms.flat())), ms(median(b.ms.flat())), cell(time, has("time")), cell(daemon, has("daemon")), cell(cpu, has("cpu")),
        has("storage calls") ? `**${storageCalls(a).toFixed(1)} to ${storageCalls(b).toFixed(1)}**` : "no change",
      ]];
    }
    return [];
  });
  const reported = new Set(rows.map(([name]) => name));
  const unclear = blind.filter(({ name, ratio }) => ratio > UNCLEAR && !reported.has(name));
  return [
    `Base: ${describe(base)}`,
    `Change: ${describe(change)}`,
    rows.length === 0
      ? `No difference beyond the noise in ${names.length} ops.`
      : `${rows.length} of ${names.length} ops differ beyond the noise.\n\n${table(["op", "base p50 ms", "change p50 ms", "time", "daemon time", "CPU", "storage calls"], rows)}`,
    `Smaller differences can hide in the noise: up to ${percent(percentile(ratios, 0.5))} for half of the ops and ${percent(percentile(ratios, 0.9))} for 9 in 10.`,
    ...(unclear.length > 0
      ? [`Too noisy to judge: ${unclear.map(({ name, ratio }) => `${name} (${ratio > 10 ? "over +900%" : percent(ratio)})`).join(", ")}. Use more rounds or a quieter machine.`]
      : []),
  ].join("\n\n") + "\n";
}
