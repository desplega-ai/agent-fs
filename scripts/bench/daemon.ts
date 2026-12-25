import { mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { SQL } from "bun";
import type { Dataset, OpCall } from "./scenarios.js";

/** Same isolation as `localEnv` in scripts/e2e.ts, as an allowlist: nothing else reaches the daemon or the CLI. */
export function isolatedEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH!, HOME: home, AGENT_FS_HOME: home, ANONYMIZED_TELEMETRY: "false", ...extra };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export interface Usage {
  /** Storage calls by method since the daemon started. */
  calls: Record<string, number>;
  /** CPU time since the daemon started. */
  cpuMs: number;
  /** One entry per request since the last time this was read: ms to answer it, without the wait for a free CPU. */
  serverMs: number[];
}

const running = new Set<Bun.Subprocess>();
process.on("exit", () => running.forEach((child) => child.kill("SIGKILL")));

/** Kill `child` when the benchmark ends before it does. */
export function track<T extends Bun.Subprocess>(child: T): T {
  running.add(child);
  void child.exited.then(() => running.delete(child));
  return child;
}

/** From this many chunks on, the daemon builds or loads a vector index in the background after it starts. */
const INDEXED_CHUNKS = 10_000;

export class Daemon {
  private child!: Bun.Subprocess;
  private db!: SQL;
  private onUsage: (usage: Usage) => void = () => {};
  url = "";
  apiKey = "";
  orgId = "";
  driveId = "";

  private constructor(readonly tree: string, readonly home: string) {}

  /** Start the daemon of `tree` on a random port. `home` keeps its data between starts, or `postgresUrl` its rows. */
  static async start(tree: string, home: string, latencyMs = 0, postgresUrl?: string): Promise<Daemon> {
    const daemon = new Daemon(tree, home);
    const port = await freePort();
    daemon.url = `http://127.0.0.1:${port}`;
    mkdirSync(join(home, "storage"), { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({
      s3: { provider: "local", root: join(home, "storage") },
      // preload.ts answers the embeddings requests.
      embedding: { provider: "openai", model: "", apiKey: "bench" },
      server: { port, host: "127.0.0.1", rateLimit: { requestsPerMinute: 0 } },
      auth: { apiKey: "" },
      minio: { containerId: "", managed: false },
      appUrl: daemon.url,
    }));
    const logPath = join(home, "daemon.log");
    const log = openSync(logPath, "w");
    daemon.child = track(Bun.spawn(
      [process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "preload.ts"), "packages/cli/src/index.ts", "server"],
      {
        cwd: tree,
        env: isolatedEnv(home, { TMPDIR: home, BENCH_TREE: tree, BENCH_STORAGE_LATENCY_MS: String(latencyMs), ...(postgresUrl && { AGENT_FS_DATABASE_URL: postgresUrl }) }),
        stdio: ["ignore", log, log],
        ipc: (usage) => daemon.onUsage(usage),
      },
    ));

    for (let i = 0; !(await fetch(`${daemon.url}/health`).then((r) => r.ok, () => false)); i++) {
      if (i > 600 || daemon.child.exitCode !== null) {
        throw new Error(`the daemon of ${tree} did not start:\n${readFileSync(logPath, "utf-8").slice(-2_000)}`);
      }
      await Bun.sleep(50);
    }
    daemon.db = postgresUrl ? new SQL(postgresUrl, { max: 1 }) : new SQL({ adapter: "sqlite", filename: join(home, "agent-fs.db"), readonly: true });
    if (postgresUrl) return daemon;
    const [{ chunks }] = await daemon.db`SELECT count(*) AS chunks FROM content_chunks`;
    while (chunks >= INDEXED_CHUNKS && !/HNSW (ready|disabled)|USearch unavailable/.test(readFileSync(logPath, "utf-8"))) {
      if (daemon.child.exitCode !== null) throw new Error(`the daemon of ${tree} died while it loaded the vector index`);
      await Bun.sleep(200);
    }
    return daemon;
  }

  /** Register the bench user and write the dataset. Call once per home. */
  async seed(dataset: Dataset): Promise<void> {
    const res = await fetch(`${this.url}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "bench@example.com" }),
    });
    const { apiKey, orgId } = (await res.json()) as { apiKey: string; orgId: string };
    const drives = await fetch(`${this.url}/orgs/${orgId}/drives`, { headers: { Authorization: `Bearer ${apiKey}` } });
    const driveId = ((await drives.json()) as any).drives[0].id;
    writeFileSync(join(this.home, "bench-user.json"), JSON.stringify({ apiKey, orgId, driveId }));
    this.signIn();
    for (const call of dataset.seed) await this.op(call);
    await this.idle();
  }

  signIn(): void {
    Object.assign(this, JSON.parse(readFileSync(join(this.home, "bench-user.json"), "utf-8")));
  }

  async op([op, params]: OpCall): Promise<void> {
    const res = await fetch(`${this.url}/orgs/${this.orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ op, ...params }),
    });
    if (!res.ok) throw new Error(`${op} ${params.path}: ${res.status} ${await res.text()}`);
    await res.arrayBuffer();
  }

  /** Wait until no file is waiting for its embeddings: that work runs after the write has answered. */
  async idle(): Promise<void> {
    while ((await this.db`SELECT 1 FROM files WHERE embedding_status = 'pending' AND is_deleted = 0 LIMIT 1`).length > 0) await Bun.sleep(20);
  }

  /** Wait until the daemon has finished what the warm-up left behind (compiling, garbage collection), at most 5 s. */
  async settle(): Promise<void> {
    let before = (await this.usage()).cpuMs;
    for (let i = 0; i < 25; i++) {
      await Bun.sleep(200);
      const { cpuMs } = await this.usage();
      if (cpuMs - before < 1) return;
      before = cpuMs;
    }
  }

  usage(): Promise<Usage> {
    return this.ask({});
  }

  /** Drop the drive listing that `glob` keeps for 3 seconds: most callers come later than that. */
  async forgetListing(): Promise<void> {
    await this.ask({ forgetDrive: [this.orgId, this.driveId] });
  }

  private ask(message: object): Promise<Usage> {
    return new Promise((resolve) => {
      this.onUsage = resolve;
      this.child.send(message);
    });
  }

  async stop(): Promise<void> {
    await this.db.close();
    this.child.kill("SIGTERM");
    await this.child.exited;
  }
}
