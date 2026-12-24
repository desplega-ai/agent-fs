#!/usr/bin/env bun
/**
 * SQLite against Postgres, on the same data. See README.md in this folder.
 *
 *   bun run scripts/bench/engines.ts --postgres postgres://postgres@127.0.0.1:5432/postgres
 *
 * The Postgres user must be allowed to create databases. They are dropped at the end.
 */
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SQL } from "bun";
import { Daemon, isolatedEnv, track } from "./daemon.js";
import { buildDataset, buildScenarios, doc, SIZES, type OpCall, type Size } from "./scenarios.js";
import { seededHome, uncommitted } from "./seed.js";
import { median, percentile } from "./stats.js";

const { values: flags } = parseArgs({
  options: {
    postgres: { type: "string" },
    size: { type: "string", default: "large" },
    rounds: { type: "string", default: "3" },
    seconds: { type: "string", default: "2" },
    /** Milliseconds added to every round trip in the third arm. */
    network: { type: "string", default: "1" },
    out: { type: "string" },
  },
});
if (!flags.postgres || !(flags.size in SIZES)) {
  console.error("Usage: bun run scripts/bench/engines.ts --postgres <url> [--size small|medium|large] [--rounds 3] [--seconds 2] [--network 1] [--out file.json]");
  process.exit(1);
}
const repo = resolve(import.meta.dir, "../..");
const work = mkdtempSync(join(tmpdir(), "agent-fs-engines-"));
const server = new SQL(flags.postgres, { max: 1 });
const databases: string[] = [];
const databaseUrl = (name: string) => Object.assign(new URL(flags.postgres!), { pathname: `/${name}` }).href;

async function createDatabase(template?: string): Promise<string> {
  const name = `afs_bench_${process.pid}_${databases.length}`;
  await server.unsafe(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ""}`);
  databases.push(name);
  return name;
}

/** Forwards to Postgres and holds every answer back, in a process of its own. */
async function slowNetwork(ms: number): Promise<string> {
  const target = new URL(flags.postgres!);
  const child = track(Bun.spawn([process.execPath, "-e", `
    const net = require("node:net");
    const proxy = net.createServer((client) => {
      const upstream = net.connect(${Number(target.port || 5432)}, ${JSON.stringify(target.hostname)});
      client.setNoDelay(true); upstream.setNoDelay(true);
      client.pipe(upstream);
      upstream.on("data", (data) => setTimeout(() => client.write(data), ${ms}));
      for (const [a, b] of [[client, upstream], [upstream, client]]) { a.on("error", () => b.destroy()); a.on("close", () => b.destroy()); }
    });
    proxy.listen(0, "127.0.0.1", () => console.log(proxy.address().port));
  `], { stdout: "pipe", stderr: "inherit" }));
  const { value } = await child.stdout.getReader().read();
  return `127.0.0.1:${Number(new TextDecoder().decode(value))}`;
}

const dataset = buildDataset(flags.size as Size);
const scenarios = buildScenarios(dataset);
const read = (name: string) => {
  const { op, params } = scenarios.find((s) => s.name === name)!;
  return (i: number): OpCall => [op!, params!(i, "")];
};
// Every file has its own number in the title.
const rareWord = (i: number): OpCall => ["fts", { pattern: `${(i * 7) % SIZES[flags.size as Size]}` }];
const write = (dir: string) => (i: number): OpCall => ["write", { path: `/bench/${dir}/${i}.md`, content: doc(1_000_000 + i, 2_000) }];

/** `clients` callers, each with one request in flight, for a fixed time. */
async function load(daemon: Daemon, clients: number, calls: (i: number) => OpCall, until: () => boolean): Promise<number[]> {
  const ms: number[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: clients }, async () => {
    while (!until()) {
      const call = calls(next++);
      const start = performance.now();
      await daemon.op(call);
      ms.push(performance.now() - start);
    }
  }));
  return ms;
}

const seconds = Number(flags.seconds);
const after = (time: number) => {
  const end = performance.now() + time * 1_000;
  return () => performance.now() >= end;
};

type Measure = (daemon: Daemon, id: string) => Promise<number[]>;
const cases: Record<string, Measure> = {};
for (const [name, calls] of [
  ["stat", () => read("stat")],
  ["ls", () => read("ls")],
  ["keyword search, common word", () => read("fts")],
  ["keyword search, rare word", () => rareWord],
  ["vector search", () => read("vec-search")],
  ["hybrid search", () => read("search")],
  ["write", write],
] as [string, (dir: string) => (i: number) => OpCall][]) {
  for (const clients of [1, 32]) {
    cases[`${name}, ${clients} at a time`] = (daemon, id) => load(daemon, clients, calls(id), after(seconds));
  }
}
cases["vector search, 1 at a time, right after the writes"] = (daemon) => load(daemon, 1, read("vec-search"), after(seconds));
cases["stat, 1 at a time, during 8 searches and 8 writes at a time"] = async (daemon, id) => {
  let done = false;
  const busy = [
    load(daemon, 4, read("fts"), () => done),
    load(daemon, 4, read("search"), () => done),
    load(daemon, 8, write(id), () => done),
  ];
  await Bun.sleep(300);
  const ms = await load(daemon, 1, read("stat"), after(3 * seconds)).finally(() => { done = true; });
  await Promise.all(busy);
  return ms;
};

try {
  const seeded = await seededHome({ tree: repo, changes: uncommitted(repo) }, flags.size as Size, work);
  const template = await createDatabase();
  const copy = Bun.spawnSync([process.execPath, "--no-env-file", "packages/cli/src/index.ts", "db", "copy"], {
    cwd: repo, env: isolatedEnv(seeded, { AGENT_FS_DATABASE_URL: databaseUrl(template) }), stdio: ["ignore", "pipe", "inherit"],
  });
  if (!copy.success) throw new Error("db copy failed");
  console.error(copy.stdout.toString());

  const network = Number(flags.network);
  const slow = network > 0 ? await slowNetwork(network) : undefined;
  if (slow) {
    const sql = new SQL(Object.assign(new URL(flags.postgres), { host: slow }).href, { max: 1 });
    const trips: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      await sql`SELECT 1`;
      trips.push(performance.now() - start);
    }
    console.error(`round trip through the slow network: p50 ${median(trips).toFixed(2)} ms`);
    await sql.close();
  }
  const arms = ["SQLite", "Postgres", ...(slow ? [`Postgres, +${network} ms`] : [])];
  const results: Record<string, { ms: number[][]; perSecond: number[] }[]> = {};
  const startLoad = loadavg()[0];

  for (let round = 0; round < Number(flags.rounds); round++) {
    const daemons: Daemon[] = [];
    for (const [n] of arms.entries()) {
      const home = join(work, `home-${n}`);
      rmSync(home, { recursive: true, force: true });
      cpSync(seeded, home, { recursive: true });
      let url: string | undefined;
      if (n > 0) {
        url = databaseUrl(await createDatabase(template));
        if (n === 2) url = Object.assign(new URL(url), { host: slow }).href;
      }
      daemons[n] = await Daemon.start(repo, home, 0, url);
      daemons[n].signIn();
      for (const name of ["stat", "ls", "fts", "vec-search", "search"]) await load(daemons[n], 4, read(name), after(0.3));
      await daemons[n].settle();
    }
    for (const [name, measure] of Object.entries(cases)) {
      console.error(`round ${round + 1}/${flags.rounds} ${name}`);
      // The arms take turns, so a busy machine slows all of them.
      for (let turn = 0; turn < arms.length; turn++) {
        const n = (round + turn) % arms.length;
        const start = performance.now();
        const ms = await measure(daemons[n], `${round}-${name.replace(/\W+/g, "-")}`);
        const arm = ((results[name] ??= [])[n] ??= { ms: [], perSecond: [] });
        arm.ms.push(ms);
        arm.perSecond.push(ms.length / ((performance.now() - start) / 1_000));
        await daemons[n].idle();
      }
    }
    for (const daemon of daemons) await daemon.stop();
  }

  const [{ version }] = await server`SELECT current_setting('server_version') AS version`;
  const number = (value: number) => value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0);
  const lines = [
    `${flags.size} dataset (${SIZES[flags.size as Size]} files), ${flags.rounds} rounds of ${seconds} s per cell, Postgres ${version}, Bun ${Bun.version}, ` +
      `${cpus().length} x ${cpus()[0].model}, load ${startLoad.toFixed(1)} to ${loadavg()[0].toFixed(1)}`,
    "",
    `| p50 / p95 ms, requests per second | ${arms.join(" | ")} |`,
    `| --- |${arms.map(() => " --: |").join("")}`,
    ...Object.entries(results).map(([name, byArm]) => `| ${name} | ${byArm.map(({ ms, perSecond }) => {
      const all = ms.flat();
      return `${number(percentile(all, 0.5))} / ${number(percentile(all, 0.95))}, ${number(median(perSecond))}/s`;
    }).join(" | ")} |`),
  ];
  console.log(lines.join("\n"));
  if (flags.out) writeFileSync(flags.out, JSON.stringify({ arms, results }));
} finally {
  for (const name of databases.reverse()) await server.unsafe(`DROP DATABASE ${name} WITH (FORCE)`).catch(() => {});
  rmSync(work, { recursive: true, force: true });
}
process.exit(0);
