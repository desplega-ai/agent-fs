#!/usr/bin/env bun
/**
 * Benchmark for agent-fs. See README.md in this folder.
 *
 *   bun run scripts/bench/run.ts [options]                  measure this checkout
 *   bun run scripts/bench/run.ts compare <base> <change>    two git refs, folders or result files
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Daemon, isolatedEnv, track } from "./daemon.js";
import { compareReport, differences, runReport, type BenchResult, type OpResult } from "./report.js";
import { buildDataset, buildScenarios, NOT_COVERED, SIZES, type Scenario, type Size } from "./scenarios.js";

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    size: { type: "string", default: "medium" },
    transports: { type: "string", default: "http,mcp,cli" },
    only: { type: "string", default: "" },
    latency: { type: "string", default: "0" },
    rounds: { type: "string", default: "5" },
    samples: { type: "string", default: "30" },
    "cli-samples": { type: "string", default: "4" },
    concurrency: { type: "string", default: "8" },
    out: { type: "string" },
  },
});

type Transport = "http" | "mcp" | "cli";
const repo = resolve(import.meta.dir, "../..");
const work = mkdtempSync(join(tmpdir(), "agent-fs-bench-"));
const worktrees: string[] = [];
process.on("exit", () => {
  for (const tree of worktrees) {
    Bun.spawnSync(["git", "worktree", "remove", "--force", tree], { cwd: repo });
    rmSync(join(tree, ".."), { recursive: true, force: true });
  }
  rmSync(work, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(130));

function sh(cwd: string, ...cmd: string[]): string {
  const { success, stdout, stderr } = Bun.spawnSync(cmd, { cwd });
  if (!success) throw new Error(`${cmd.join(" ")} failed in ${cwd}:\n${stderr}`);
  return stdout.toString().trim();
}

interface Side {
  label: string;
  tree: string;
  sha: string;
  /** Changes in packages/ that are not committed. */
  changes: string;
}

const uncommitted = (tree: string) => sh(tree, "git", "status", "--porcelain", "packages") + sh(tree, "git", "diff", "HEAD", "packages");

/** A folder is used as it is. A git ref gets its own worktree. */
function checkout(target: string): Side {
  let tree = resolve(target);
  if (!existsSync(tree)) {
    // In .git, not in the temp folder: on the disk of the repo, Bun can hardlink the 1.8 GB of node_modules instead of copying it.
    tree = join(mkdtempSync(join(resolve(repo, sh(repo, "git", "rev-parse", "--git-common-dir")), "bench-")), "agent-fs");
    worktrees.push(tree);
    sh(repo, "git", "worktree", "add", "--detach", tree, target);
    sh(tree, process.execPath, "install", "--frozen-lockfile");
  }
  // The CLI is measured as npm ships it. The daemon runs from source, so preload.ts can reach the storage adapter.
  if (flags.transports.includes("cli")) sh(tree, process.execPath, "run", "build");
  return {
    label: target,
    tree,
    sha: sh(tree, "git", "rev-parse", "--short", "HEAD"),
    changes: uncommitted(tree),
  };
}

/** A home with the dataset in it, written by the code of `side`. Kept in the temp folder for the next run. */
async function seededHome(side: Side, size: Size): Promise<string> {
  const key = Bun.hash(sh(side.tree, "git", "rev-parse", "HEAD:packages") + JSON.stringify(buildDataset(size))).toString(36);
  const cached = join(tmpdir(), "agent-fs-bench-seed", `${size}-${key}`);
  if (!side.changes && existsSync(cached)) return cached;
  console.error(`seeding ${SIZES[size]} files`);
  const home = join(work, "seed");
  const daemon = await Daemon.start(side.tree, home);
  await daemon.seed(buildDataset(size));
  await daemon.stop();
  // A second start builds the vector index of a big drive and saves it for every later one.
  await (await Daemon.start(side.tree, home)).stop();
  if (side.changes) return home;
  mkdirSync(join(cached, ".."), { recursive: true });
  // Two runs can finish seeding at once: the first one wins.
  if (!existsSync(cached)) renameSync(home, cached);
  return cached;
}

/** One call: ms from start to last byte, and the CPU time of the CLI process. Throws unless it succeeded. */
async function call(daemon: Daemon, transport: Transport, s: Scenario, i: number, dir: string): Promise<{ ms: number; cpuMs: number }> {
  const params = s.params?.(i, dir) ?? {};
  if (transport === "cli") {
    const args = s.cli!(params);
    const start = performance.now();
    const child = track(Bun.spawn([process.execPath, "--no-env-file", join(daemon.tree, "packages/cli/dist/cli.js"), ...args], {
      env: isolatedEnv(join(work, "cli-home"), { AGENT_FS_API_URL: daemon.url, AGENT_FS_API_KEY: daemon.apiKey }),
      stdio: ["ignore", "pipe", "pipe"],
    }));
    const [, stderr, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
    const ms = performance.now() - start;
    if (code !== 0) throw new Error(`cli ${s.name}: exit ${code}\n${stderr}`);
    return { ms, cpuMs: Number(child.resourceUsage()!.cpuTime.total) / 1_000 };
  }

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${daemon.apiKey}`,
  };
  let url = `${daemon.url}/orgs/${daemon.orgId}/ops`;
  let init: RequestInit = { method: "POST", headers, body: JSON.stringify({ op: s.op, ...params }) };
  if (transport === "mcp") {
    url = `${daemon.url}/mcp`;
    const rpc = s.op ? { method: "tools/call", params: { name: s.op, arguments: params } } : { method: "ping" };
    init = { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...rpc }) };
  } else if (s.http) {
    const { method, path, body } = s.http(i, dir);
    url = path === "/health" ? `${daemon.url}${path}` : `${daemon.url}/orgs/${daemon.orgId}/drives/${daemon.driveId}${path}`;
    init = { method, headers: { ...headers, "Content-Type": "application/octet-stream" }, body };
  }
  const start = performance.now();
  const res = await fetch(url, init);
  const text = await res.text();
  const ms = performance.now() - start;
  if (!res.ok || (transport === "mcp" && /"isError":true|"error":\{/.test(text))) {
    throw new Error(`${transport} ${s.name}: ${res.status} ${text.slice(0, 500)}`);
  }
  return { ms, cpuMs: 0 };
}

const round3 = (value: number) => Number(value.toFixed(3));

const runs = (s: Scenario, transport: Transport) =>
  transport === "cli" ? !!s.cli : transport === "mcp" ? !!s.op || s.name === "(no-op)" : !!(s.op || s.http);

let seeded: string | undefined;

/**
 * Measure every side on the same samples. The sides take turns call by call, so a busy machine slows all of them.
 * `suspects` limits the run to those ops, by the names in the result.
 */
async function measure(sides: Side[], suspects?: string[]): Promise<BenchResult[]> {
  const size = flags.size as Size;
  const rounds = Number(flags.rounds);
  const concurrency = Number(flags.concurrency);
  const latencyMs = Number(flags.latency);
  const only = flags.only.split(",").filter(Boolean);
  const scenarios = buildScenarios(buildDataset(size)).filter((s) => only.length === 0 || only.includes(s.name));
  const transports = flags.transports.split(",") as Transport[];
  const batches = [false, true].flatMap((writes) =>
    transports.flatMap((transport) => scenarios
      .filter((s) => !!s.writes === writes && runs(s, transport))
      .map((s) => ({ s, transport, name: `${transport} ${s.name}` }))
      .filter(({ name }) => !suspects || suspects.includes(name))));
  // Both sides start from the drive the base wrote, as a deploy of the change would.
  const template = (seeded ??= await seededHome(sides[0], size));
  const ops = sides.map((): Record<string, OpResult> => ({}));
  const load = loadavg()[0];

  for (let round = 0; round < rounds; round++) {
    const daemons: Daemon[] = [];
    // Whatever still favours the side that starts last evens out: they swap places every round.
    const order = sides.map((_, n) => (n + round) % sides.length);
    for (const n of order) {
      const side = sides[n];
      // The daemon and the CLI load the source again in every round.
      if (uncommitted(side.tree) !== side.changes) throw new Error(`${side.tree} changed during the run, so its rounds are not comparable`);
      const home = join(work, `home-${n}`);
      rmSync(home, { recursive: true, force: true });
      cpSync(template, home, { recursive: true });
      daemons[n] = await Daemon.start(side.tree, home, latencyMs);
      daemons[n].signIn();
    }
    // A fresh daemon answers its first requests slowly. Without this pass the first ops of a run would carry that.
    for (const s of scenarios.filter((s) => !s.writes && runs(s, "http"))) {
      for (let i = 0; i < 5; i++) for (const n of order) await call(daemons[n], "http", s, i, "");
    }
    for (const daemon of daemons) await daemon.settle();

    for (const [b, { s, transport, name }] of batches.entries()) {
      if (batches[b - 1]?.transport !== transport) console.error(`round ${round + 1}/${rounds} ${transport} ${s.writes ? "writes" : "reads"}`);
      const samples = Number(transport === "cli" ? flags["cli-samples"] : flags.samples);
      const warmup = transport === "cli" ? 1 : 3;
      // Throughput is for the single report. A comparison spends its time on more rounds, and a parallel CLI only measures the client.
      // A burst on a cached listing would measure the cache, so those ops have no throughput either.
      const burst = sides.length > 1 || transport === "cli" || s.uncached ? 0 : Math.max(samples, concurrency);
      const dir = `/scratch/${transport}-${s.name.replace(/\W+/g, "-")}`;
      const results = ops.map((o) => (o[name] ??= { ms: [], serverMs: [], cpuMs: [], opsPerSec: [], calls: [] }));
      for (const n of order) {
        const daemon = daemons[n];
        for (let i = 0; i < warmup + samples + burst; i++) for (const c of s.prepare?.(i, dir) ?? []) await daemon.op(c);
        for (let i = 0; i < warmup; i++) await call(daemon, transport, s, i, dir);
        await daemon.idle();
      }
      const before = await Promise.all(daemons.map((d) => d.usage()));
      const calledMs = sides.map((): number[] => []);
      const cliCpuMs = sides.map(() => 0);
      for (let i = warmup; i < warmup + samples; i++) {
        for (let turn = 0; turn < sides.length; turn++) {
          const n = (i + round + turn) % sides.length;
          if (s.uncached) await daemons[n].forgetListing();
          const { ms, cpuMs } = await call(daemons[n], transport, s, i, dir);
          calledMs[n].push(round3(ms));
          cliCpuMs[n] += cpuMs;
        }
      }
      for (const [n, daemon] of daemons.entries()) {
        await daemon.idle();
        const after = await daemon.usage();
        const calls: Record<string, number> = {};
        for (const [method, total] of Object.entries(after.calls)) {
          const perOp = (total - (before[n].calls[method] ?? 0)) / samples;
          if (perOp > 0) calls[method] = perOp;
        }
        // A CLI command can send several requests: add them up per call.
        const perCall = after.serverMs.length / samples;
        const serverMs = calledMs[n].map((_, i) =>
          round3(after.serverMs.slice(Math.round(i * perCall), Math.round((i + 1) * perCall)).reduce((a, b) => a + b, 0)));
        results[n].ms.push(calledMs[n]);
        results[n].serverMs.push(serverMs);
        results[n].cpuMs.push(round3((after.cpuMs - before[n].cpuMs + cliCpuMs[n]) / samples));
        results[n].calls.push(calls);
      }
      if (burst > 0) {
        let next = warmup + samples;
        const end = next + burst;
        const start = performance.now();
        await Promise.all(Array.from({ length: Math.min(concurrency, s.maxParallel ?? concurrency) }, async () => {
          while (next < end) await call(daemons[0], transport, s, next++, dir);
        }));
        results[0].opsPerSec.push((burst / (performance.now() - start)) * 1_000);
        await daemons[0].idle();
      }
    }
    for (const daemon of daemons) await daemon.stop();
  }

  return sides.map((side, n) => ({
    meta: {
      label: side.label, sha: side.sha + (side.changes ? "+changes" : ""), date: new Date().toISOString(),
      bun: Bun.version, cpu: `${cpus().length} x ${cpus()[0].model}`, load: [load, loadavg()[0]],
      size, files: SIZES[size], latencyMs, rounds, concurrency,
      transports: flags.transports, only: flags.only, samples: `${flags.samples}/${flags["cli-samples"]}`,
    },
    ops: ops[n],
  }));
}

async function reportUncovered(): Promise<void> {
  const { getRegisteredOps } = await import("../../packages/core/src/ops/index.js");
  const covered = new Set(buildScenarios(buildDataset("small")).map((s) => s.op));
  const missing = getRegisteredOps().filter((op) => !covered.has(op) && !(op in NOT_COVERED));
  if (missing.length > 0) console.error(`not benchmarked, add them to scenarios.ts: ${missing.join(", ")}`);
}

if (!(flags.size in SIZES)) throw new Error(`--size is one of ${Object.keys(SIZES).join(", ")}`);
const out = resolve(flags.out ?? join(tmpdir(), `agent-fs-bench-${new Date().toISOString().replace(/\W/g, "").slice(0, 15)}`));
const save = (name: string, content: string) => {
  writeFileSync(name, content);
  console.error(`wrote ${name}`);
};

const names = buildScenarios(buildDataset("small")).map((s) => s.name);
for (const [flag, known] of [["only", names], ["transports", ["http", "mcp", "cli"]]] as ["only" | "transports", string[]][]) {
  const unknown = flags[flag].split(",").filter((value) => value && !known.includes(value));
  if (unknown.length > 0) throw new Error(`--${flag} does not know ${unknown.join(", ")}. It knows ${known.join(", ")}`);
}

const [command, ...targets] = positionals;
if (command && Number(flags.rounds) < 3) throw new Error("a comparison needs at least 3 rounds");
if (!command) {
  await reportUncovered();
  const [result] = await measure([checkout(repo)]);
  save(`${out}.json`, JSON.stringify(result));
  save(`${out}.md`, runReport(result));
  console.log(runReport(result));
} else if (command === "compare" && targets.length === 2) {
  const files = targets.every((t) => t.endsWith(".json"));
  const sides = files ? [] : targets.map(checkout);
  const [base, change]: BenchResult[] = files ? await Promise.all(targets.map((t) => Bun.file(t).json())) : await measure(sides);
  // Two files cannot be measured again, so they have to meet the stricter level.
  const level = files ? 99.9 : 99;
  let found = differences(base, change, level);
  if (!files) {
    save(`${out}-base.json`, JSON.stringify(base));
    save(`${out}-change.json`, JSON.stringify(change));
    const suspects = Object.keys(base.ops).filter((name) => found.some((d) => d.startsWith(`${name} `)));
    if (suspects.length > 0) {
      // With about 80 ops and 3 measures, chance alone makes some look different. It rarely does so twice.
      console.error(`measuring again: ${found.join(", ")}`);
      const again = await measure(sides, suspects) as [BenchResult, BenchResult];
      const foundAgain = differences(...again, level);
      found = found.filter((d) => foundAgain.includes(d));
    }
  }
  const report = compareReport(base, change, found, level);
  save(`${out}.md`, report);
  console.log(report);
} else {
  console.error(`Usage: bun run scripts/bench/${basename(import.meta.path)} [compare <base> <change>] [options], see scripts/bench/README.md`);
  process.exit(1);
}
process.exit(0);
