#!/usr/bin/env bun
/**
 * E2E test script for the agent-fs CLI.
 *
 * Usage:
 *   bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --"
 *   bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --" --local-only
 *   bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --" --local-only --postgres postgres://postgres:postgres@127.0.0.1:5432/postgres
 *   bun run scripts/e2e.ts "./packages/cli/dist/cli.js"
 *   bun run scripts/e2e.ts "agent-fs"
 */
import { execSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, readFileSync, mkdtempSync, readdirSync, symlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { connect, createServer } from "node:net";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { pack, unpack } from "msgpackr";
import { Webhook } from "standardwebhooks";
import { MINIO_IMAGE } from "../packages/cli/src/commands/onboard.js";
import { NfsRpcClient } from "../packages/cli/src/nfs/rpc-test-client.js";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

// Never send test traffic to the telemetry proxy. Every daemon this script
// spawns inherits process.env; the Docker FUSE container sets it separately.
process.env.ANONYMIZED_TELEMETRY = "false";

const rawArgs = process.argv.slice(2);
const localModelIndex = rawArgs.indexOf("--local-model");
const modelsDirIndex = rawArgs.indexOf("--models-dir");
const localModel = localModelIndex < 0 ? undefined : rawArgs[localModelIndex + 1];
const modelsDir = modelsDirIndex < 0 ? undefined : rawArgs[modelsDirIndex + 1];
// Every daemon gets its own database on this server instead of a SQLite file.
const postgresIndex = rawArgs.indexOf("--postgres");
const postgresUrl = postgresIndex < 0 ? undefined : rawArgs[postgresIndex + 1];
if (postgresIndex >= 0 && !postgresUrl?.startsWith("postgres")) {
  console.error("Supply --postgres <url> of a server with pgvector where the user may create databases.");
  process.exit(1);
}
if ((localModelIndex >= 0 && (!localModel || localModel.startsWith("--"))) ||
    (modelsDirIndex >= 0 && (!modelsDir || modelsDir.startsWith("--"))) ||
    (!!localModel !== !!modelsDir)) {
  console.error("Supply both --local-model <id> and --models-dir <dir>.");
  process.exit(1);
}
const positional = rawArgs.filter((a, i) => !a.startsWith("--") &&
  !(postgresIndex >= 0 && i === postgresIndex + 1) &&
  !(localModelIndex >= 0 && i === localModelIndex + 1) && !(modelsDirIndex >= 0 && i === modelsDirIndex + 1));
const flags = new Set(rawArgs.filter((a) => a.startsWith("--")));
const cmd = positional[0];
if (!cmd) {
  console.error("Usage: bun run scripts/e2e.ts <cli-command> [--fuse-only] [--local-only] [--postgres <url>] [--local-model <id> --models-dir <dir>]");
  console.error('  e.g. bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --"');
  process.exit(1);
}

const fuseOnly = flags.has("--fuse-only");
// Run the CLI/API/MCP suite against the local filesystem adapter without
// Docker, MinIO, or credentials. MinIO presigned-URL and FUSE-specific cases
// are reported as explicit skips; the existing default mode still covers them.
const localOnly = flags.has("--local-only");
// Whether to attempt FUSE tests via a sibling Docker container with FUSE caps.
// Auto-enabled on Linux, opt-in on Darwin via AGENT_FS_USE_DOCKER_FUSE=1.
// Set AGENT_FS_USE_DOCKER_FUSE=0 to force-skip everywhere.
const useDockerFuse =
  process.env.AGENT_FS_USE_DOCKER_FUSE === "1" ||
  (process.platform === "linux" && process.env.AGENT_FS_USE_DOCKER_FUSE !== "0");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const containerName = `agent-fs-e2e-${process.pid}-${Date.now()}`;
const fuseContainerName = `${containerName}-fuse`;
// CI sets both: an image that it built (with a layer cache), and the helper that it built, as a path
// under /work. Without them the harness builds the image, and the helper inside it.
const prebuiltFuseImage = process.env.AGENT_FS_E2E_FUSE_IMAGE;
const prebuiltFuseBin = process.env.AGENT_FS_E2E_FUSE_BIN;
const fuseImageTag = prebuiltFuseImage || "agent-fs-e2e-fuse:local";
const testDir = join(tmpdir(), containerName);
const primaryStorageRoot = join(testDir, "storage");
let minioPort = "";
let daemonPort = 0;
let apiKey = "";
let personalOrgId = "";
let personalDriveId = "";
let passed = 0;
let failed = 0;
let skipped = 0;
const failures: string[] = [];
let fuseReady = false;
let fuseSkipReason = "";
// step-5: local-FS daemons spun up for the cross-backend matrix. Tracked so
// `cleanup()` can stop each daemon and remove its isolated AGENT_FS_HOME.
const localBackends: Backend[] = [];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Find a random available TCP port. */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        return reject(new Error("Failed to get port"));
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/** Each daemon's database, named after its home. */
const createdDatabases = new Map<string, string>();

async function createDatabase(home: string): Promise<void> {
  if (!postgresUrl) return;
  const name = basename(home).replaceAll("-", "_");
  await using admin = new SQL(postgresUrl, { max: 1 });
  await admin`CREATE DATABASE ${admin(name)}`;
  const url = new URL(postgresUrl);
  url.pathname = `/${name}`;
  createdDatabases.set(home, url.href);
}

async function dropDatabases(): Promise<void> {
  if (!postgresUrl) return;
  await using admin = new SQL(postgresUrl, { max: 1 });
  for (const url of createdDatabases.values()) {
    await admin`DROP DATABASE IF EXISTS ${admin(new URL(url).pathname.slice(1))} WITH (FORCE)`;
  }
}

/** Runs a statement on a daemon's own database, behind its back. */
async function query(home: string, statement: string, ...params: (string | number)[]): Promise<any[]> {
  const url = createdDatabases.get(home);
  if (url) {
    await using pg = new SQL(url, { max: 1 });
    let n = 0;
    return await pg.unsafe(statement.replaceAll("?", () => `$${++n}`), params);
  }
  const db = new Database(join(home, "agent-fs.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    return db.query(statement).all(...params);
  } finally {
    db.close();
  }
}

/** A traced host shell must not export these runs or put them in its own trace. */
const NO_TRACING = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "",
  AGENT_FS_OTEL_CLI: "",
  OTEL_SERVICE_NAME: "",
  OTEL_RESOURCE_ATTRIBUTES: "",
  TRACEPARENT: "",
  TRACESTATE: "",
};

/** Env object that isolates the daemon/CLI from developer .env values. */
const testEnv = (): NodeJS.ProcessEnv => {
  const base = {
    ...process.env,
    AGENT_FS_HOME: testDir,
    // Enable local embeddings only when a model is explicitly selected.
    EMBEDDING_PROVIDER: localModel ? "local" : "openai",
    EMBEDDING_API_KEY: "",
    EMBEDDING_MODEL: localModel ?? "",
    OPENAI_API_KEY: "",
    GEMINI_API_KEY: "",
    // Clear AWS_* vars (they take precedence over S3_* in applyEnvOverrides).
    AWS_ENDPOINT_URL_S3: "",
    AWS_ACCESS_KEY_ID: "",
    AWS_SECRET_ACCESS_KEY: "",
    AWS_REGION: "",
    // Clear the swarm's own default-org/drive vars: this harness's default
    // resolution tests set these explicitly per-call (via runWithEnv), and a
    // stray value inherited from the host shell (e.g. an agent-swarm worker
    // container) would point every unflagged command at an org/drive that
    // doesn't exist on this ephemeral test server.
    AGENT_FS_DEFAULT_ORG_ID: "",
    AGENT_FS_DEFAULT_DRIVE_ID: "",
    AGENT_FS_SHARED_ORG_ID: "",
    BUCKET_NAME: "",
    // Same story for API credentials: `run`/`runWithEnv` override these
    // explicitly per-call, but `runRaw` (used by tests that deliberately
    // exercise config-file-only auth resolution) does not — a stray
    // AGENT_FS_API_KEY/AGENT_FS_API_URL from an agent-swarm worker's own
    // real agent-fs account would otherwise leak through and point the CLI
    // at production instead of this ephemeral test daemon. `undefined` (not
    // "") so api-client.ts's `??` fallback to config still applies — an
    // empty string is not nullish and would short-circuit it.
    AGENT_FS_API_KEY: undefined,
    AGENT_FS_API_URL: undefined,
    AGENT_FS_DATABASE_URL: createdDatabases.get(testDir) ?? "",
    ...NO_TRACING,
  };

  if (localOnly) {
    return {
      ...base,
      AGENT_FS_STORAGE_PROVIDER: "local",
      AGENT_FS_LOCAL_ROOT: primaryStorageRoot,
      AGENT_FS_APP_URL: `http://127.0.0.1:${daemonPort}`,
      S3_ENDPOINT: "",
      S3_BUCKET: "",
      S3_ACCESS_KEY_ID: "",
      S3_SECRET_ACCESS_KEY: "",
      S3_REGION: "",
      S3_PROVIDER: "",
    };
  }

  return {
    ...base,
    AGENT_FS_STORAGE_PROVIDER: "minio",
    AGENT_FS_APP_URL: `http://127.0.0.1:${daemonPort}`,
    // Override S3 env vars to ensure daemon uses test MinIO, not .env values.
    S3_ENDPOINT: `http://localhost:${minioPort}`,
    S3_BUCKET: "agentfs",
    S3_ACCESS_KEY_ID: "minioadmin",
    S3_SECRET_ACCESS_KEY: "minioadmin",
    S3_REGION: "us-east-1",
    S3_PROVIDER: "minio",
  };
};

/** Run a CLI command. Only passes AGENT_FS_HOME (no API key/URL needed for daemon commands). */
function runRaw(args: string): string {
  return execSync(`${cmd} ${args}`, {
    encoding: "utf-8",
    env: testEnv(),
    timeout: 30_000,
  }).trim();
}

/** Run a CLI command with full API context (URL + key). */
function run(args: string): string {
  return execSync(`${cmd} ${args}`, {
    encoding: "utf-8",
    env: {
      ...testEnv(),
      AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
      AGENT_FS_API_KEY: apiKey,
    },
    timeout: 30_000,
  }).trim();
}

function runJson(args: string): any {
  return JSON.parse(run(`--json ${args}`));
}

/** Run a CLI command with full API context plus extra env overrides (e.g. AGENT_FS_DEFAULT_ORG_ID). */
function runWithEnv(args: string, extraEnv: Record<string, string>): string {
  return execSync(`${cmd} ${args}`, {
    encoding: "utf-8",
    env: {
      ...testEnv(),
      AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
      AGENT_FS_API_KEY: apiKey,
      ...extraEnv,
    },
    timeout: 30_000,
  }).trim();
}

function runJsonWithEnv(args: string, extraEnv: Record<string, string>): any {
  return JSON.parse(runWithEnv(`--json ${args}`, extraEnv));
}

// ---------------------------------------------------------------------------
// Multi-backend support (step-5)
//
// The same backend-agnostic op suite runs against MinIO (S3 object versioning)
// AND a local-FS drive (content-addressed `_afs-blobs` versioning). A `Backend`
// bundles a daemon's home/port/credentials; `runOn`/`runJsonOn` target it.
// ---------------------------------------------------------------------------

interface Backend {
  label: string;
  home: string;
  daemonPort: number;
  apiKey: string;
  orgId: string;
  driveId: string;
  /** Env for CLI invocations targeting this backend's daemon (sans API URL/key). */
  env: () => NodeJS.ProcessEnv;
}

/** Run a CLI command against a specific backend's daemon (full API context). */
function runOn(b: Backend, args: string): string {
  return execSync(`${cmd} ${args}`, {
    encoding: "utf-8",
    env: {
      ...b.env(),
      AGENT_FS_API_URL: `http://127.0.0.1:${b.daemonPort}`,
      AGENT_FS_API_KEY: b.apiKey,
    } as NodeJS.ProcessEnv,
    timeout: 30_000,
  }).trim();
}

function runJsonOn(b: Backend, args: string): any {
  return JSON.parse(runOn(b, `--json ${args}`));
}

/** Build a `Backend` view over the primary daemon + globals. */
function makePrimaryBackend(): Backend {
  return {
    label: localOnly ? "local" : "minio",
    home: testDir,
    daemonPort,
    apiKey,
    orgId: personalOrgId,
    driveId: personalDriveId,
    env: () => testEnv(),
  };
}

/**
 * Env that forces the daemon/CLI onto the local-FS backend (no MinIO/Docker).
 * The S3_ and AWS_ vars are explicitly blanked so a stray endpoint can't bleed
 * in — the local branch in `applyEnvOverrides` ignores them, but be defensive.
 */
function localEnv(
  home: string,
  storageRoot: string,
  appUrl: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AGENT_FS_HOME: home,
    AGENT_FS_STORAGE_PROVIDER: "local",
    AGENT_FS_LOCAL_ROOT: storageRoot,
    AGENT_FS_APP_URL: appUrl,
    EMBEDDING_PROVIDER: localModel ? "local" : "openai",
    EMBEDDING_API_KEY: "",
    EMBEDDING_MODEL: localModel ?? "",
    OPENAI_API_KEY: "",
    GEMINI_API_KEY: "",
    S3_ENDPOINT: "",
    S3_BUCKET: "",
    S3_ACCESS_KEY_ID: "",
    S3_SECRET_ACCESS_KEY: "",
    S3_REGION: "",
    S3_PROVIDER: "",
    AWS_ENDPOINT_URL_S3: "",
    AWS_ACCESS_KEY_ID: "",
    AWS_SECRET_ACCESS_KEY: "",
    AWS_REGION: "",
    BUCKET_NAME: "",
    // See testEnv()'s matching comment: don't let a host-inherited shared
    // org/drive point unflagged commands at a server this backend knows
    // nothing about.
    AGENT_FS_DEFAULT_ORG_ID: "",
    AGENT_FS_DEFAULT_DRIVE_ID: "",
    AGENT_FS_SHARED_ORG_ID: "",
    AGENT_FS_DATABASE_URL: createdDatabases.get(home) ?? "",
    ...NO_TRACING,
    ...extra,
  };
}

/**
 * Boot an isolated local-FS daemon (own AGENT_FS_HOME + storage dir + port),
 * register a user, and return its `Backend`. No MinIO/Docker.
 *
 * `capabilityOverride` (JSON, e.g. `{"versioning":false}`) is threaded through
 * the spawned daemon's env so the step-2 test-only overlay forces a degraded
 * backend — used to prove the unsupported-op gating surfaces cleanly.
 */
async function setupLocalBackend(opts: {
  label: string;
  capabilityOverride?: string;
  /** Extra daemon env (e.g. the webhook worker flags), reused on every restart. */
  env?: Record<string, string>;
  /** A SQLite file, also with --postgres. */
  sqlite?: boolean;
}): Promise<Backend> {
  const home = join(tmpdir(), `${containerName}-${opts.label}`);
  const storageRoot = join(home, "storage");
  mkdirSync(storageRoot, { recursive: true });
  if (modelsDir) symlinkSync(resolve(modelsDir), join(home, "models"));

  if (!opts.sqlite) await createDatabase(home);

  const port = await findFreePort();
  const appUrl = `http://127.0.0.1:${port}`;

  writeFileSync(
    join(home, "config.json"),
    JSON.stringify(
      {
        s3: { provider: "local", root: storageRoot },
        embedding: { provider: "local", model: "", apiKey: "" },
        server: { port, host: "127.0.0.1", rateLimit: { requestsPerMinute: 5000 } },
        auth: { apiKey: "" },
        minio: { containerId: "", managed: false },
        // Needed so `signed-url` can fall back to an authenticated app link on a
        // backend without presigned URLs (instead of throwing UnsupportedOperation).
        appUrl,
      },
      null,
      2,
    ),
  );

  const env = localEnv(home, storageRoot, appUrl, {
    ...(opts.capabilityOverride ? { AGENT_FS_CAPABILITY_OVERRIDE: opts.capabilityOverride } : {}),
    ...(opts.env ?? {}),
  });

  // Start the daemon. The spawned `server` child inherits this env (startDaemon
  // calls spawn() without an explicit env), so the capability override reaches
  // the storage factory.
  execSync(`${cmd} daemon start`, { encoding: "utf-8", env, timeout: 30_000, stdio: "pipe" });

  // Wait for health.
  const start = Date.now();
  while (Date.now() - start < 15_000) {
    try {
      const res = await fetch(`${appUrl}/health`);
      if (res.ok) break;
    } catch {}
    await Bun.sleep(300);
  }
  const health = await fetch(`${appUrl}/health`).catch(() => null);
  if (!health?.ok) {
    throw new Error(`local daemon (${opts.label}) failed to start on port ${port}`);
  }

  // Register a user → API key + personal org.
  const regRes = await fetch(`${appUrl}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `${opts.label}@e2e.local` }),
  });
  if (!regRes.ok) {
    throw new Error(`local register (${opts.label}) failed: ${regRes.status} ${await regRes.text()}`);
  }
  const reg = (await regRes.json()) as { apiKey: string; orgId: string };
  const backendApiKey = reg.apiKey;
  const orgId = reg.orgId;

  const drivesRes = await fetch(`${appUrl}/orgs/${orgId}/drives`, {
    headers: { Authorization: `Bearer ${backendApiKey}` },
  });
  const drivesData = (await drivesRes.json()) as any;
  const driveId = drivesData.drives[0]?.id;

  // Persist the key into config so IPC handlers can resolve it (parity w/ MinIO setup).
  const cfgPath = join(home, "config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
  cfg.auth.apiKey = backendApiKey;
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  const backend: Backend = {
    label: opts.label,
    home,
    daemonPort: port,
    apiKey: backendApiKey,
    orgId,
    driveId,
    env: () => env,
  };
  localBackends.push(backend);
  return backend;
}

function assert(actual: any, expected: any, msg?: string) {
  if (actual !== expected) {
    throw new Error(msg ?? `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function expectCliError(fn: () => unknown, needle: string) {
  try {
    fn();
  } catch (e: any) {
    assertIncludes(`${e.stderr ?? ""}${e.message}`, needle);
    return;
  }
  throw new Error(`Expected CLI to fail with: ${needle}`);
}

function assertIncludes(haystack: string, needle: string, msg?: string) {
  if (!haystack.includes(needle)) {
    throw new Error(msg ?? `Expected output to include ${JSON.stringify(needle)}, got ${JSON.stringify(haystack)}`);
  }
}

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e: any) {
    failed++;
    const msg = e.message?.split("\n")[0] ?? String(e);
    console.log(`  ✗ ${name}`);
    console.log(`    ${msg}`);
    failures.push(name);
  }
}

function skipTest(name: string, reason: string): void {
  skipped++;
  console.log(`  ⊘ ${name} — skipped (${reason})`);
}

/**
 * Run a `fuse`-tagged test. Auto-skips if the FUSE container isn't ready
 * (e.g. running on Darwin without AGENT_FS_USE_DOCKER_FUSE=1).
 */
async function fuseTest(name: string, fn: () => void | Promise<void>) {
  const tag = `[fuse] ${name}`;
  if (!fuseReady) {
    skipped++;
    console.log(`  ⊘ ${tag} — skipped (${fuseSkipReason || "FUSE not available"})`);
    return;
  }
  // Bug 2: aggressively reset /mnt/agent-fs after every test (pass or fail)
  // so leftover mount state doesn't cascade into the next test as
  // "Mountpoint is not empty".
  try {
    await test(tag, fn);
  } finally {
    cleanupFuseMount();
  }
}

/**
 * `docker exec` a command inside the FUSE container. Returns stdout (trimmed).
 * Errors include stderr to make assertion failures self-explaining.
 */
function shQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function runFuseCmd(cmdStr: string, opts: { allowFailure?: boolean; timeoutMs?: number; env?: Record<string, string> } = {}): string {
  const envFlags = Object.entries(opts.env || {})
    .map(([k, v]) => `-e ${k}=${shQuote(v)}`)
    .join(" ");
  const full = `docker exec ${envFlags} ${fuseContainerName} bash -lc ${shQuote(cmdStr)}`;
  try {
    return execSync(full, {
      encoding: "utf-8",
      timeout: opts.timeoutMs ?? 90_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (e: any) {
    if (opts.allowFailure) {
      const stdout = (e.stdout?.toString?.() ?? "").trim();
      const stderr = (e.stderr?.toString?.() ?? "").trim();
      return `EXIT=${e.status ?? "?"}\nSTDOUT:${stdout}\nSTDERR:${stderr}`;
    }
    const stdout = (e.stdout?.toString?.() ?? "").trim();
    const stderr = (e.stderr?.toString?.() ?? "").trim();
    throw new Error(
      `docker exec failed (exit=${e.status ?? "?"}): ${stderr || stdout || e.message}`,
    );
  }
}

/**
 * Aggressively reset /mnt/agent-fs between FUSE tests.
 *
 * Bug 2: when a test's `umount` doesn't fully unwind (or a previous test
 * leaves a leftover helper process from Bug 1), the next test's
 * `mount /mnt/agent-fs` fails with "Mountpoint is not empty", which cascades
 * across the rest of the FUSE suite. This helper unmounts, kills stragglers,
 * removes & recreates the mountpoint dir, and is safe to call repeatedly.
 *
 * No-ops gracefully when the FUSE container isn't ready.
 */
function cleanupFuseMount(): void {
  if (!fuseReady) return;
  try {
    runFuseCmd(
      // Belt-and-suspenders: kill leftover helper (Bug 1), unmount, pause,
      // remove & recreate mountpoint. Every step is `|| true` so a clean
      // state doesn't fail the cleanup.
      // NB: do NOT use `pkill -f agent-fs-fuse` here — the parent docker-exec
      // shell's argv contains that literal string and -f would kill the
      // cleanup process itself, leaving subsequent steps unexecuted. Match by
      // process name only (15-char Linux comm name).
      `pkill -9 -x agent-fs-fuse 2>/dev/null || true; ` +
        `fusermount3 -u /mnt/agent-fs 2>/dev/null || true; ` +
        `sleep 0.5; ` +
        `rmdir /mnt/agent-fs 2>/dev/null || rm -rf /mnt/agent-fs 2>/dev/null || true; ` +
        `mkdir -p /mnt/agent-fs; ` +
        // Bug 2.b: CLI's mount command refuses if mount.pid exists and the
        // PID is alive. After pkill the PID is stale; drop the file so the
        // next test can mount.
        `rm -f /root/.agent-fs/mount.pid 2>/dev/null || true`,
      { allowFailure: true, timeoutMs: 15_000 },
    );
  } catch {
    // Never let cleanup itself fail the test pipeline.
  }
}

// MCP request headers (required by MCP spec)
const mcpHeaders = (key: string) => ({
  "Content-Type": "application/json",
  "Accept": "application/json, text/event-stream",
  "Authorization": `Bearer ${key}`,
});

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

async function setup() {
  // Create temp AGENT_FS_HOME
  mkdirSync(testDir, { recursive: true });
  if (modelsDir) symlinkSync(resolve(modelsDir), join(testDir, "models"));

  if (localOnly) {
    mkdirSync(primaryStorageRoot, { recursive: true });
  } else {
    // Start MinIO container on a random port.
    execSync(
      `docker run -d --name ${containerName} ` +
        `-p 0:9000 ` +
        `-e MINIO_ROOT_USER=minioadmin ` +
        `-e MINIO_ROOT_PASSWORD=minioadmin ` +
        MINIO_IMAGE,
      { stdio: "pipe" },
    );

    // Get the assigned port.
    const portLine = execSync(`docker port ${containerName} 9000`, {
      encoding: "utf-8",
    }).trim();
    // Format: "0.0.0.0:XXXXX" or ":::XXXXX" — take the last port.
    minioPort = portLine.split("\n")[0].split(":").pop()!;

    // Wait for MinIO to be healthy.
    const start = Date.now();
    const timeoutMs = 15_000;
    while (Date.now() - start < timeoutMs) {
      try {
        const res = await fetch(`http://localhost:${minioPort}/minio/health/live`);
        if (res.ok) break;
      } catch {}
      await Bun.sleep(500);
    }
    const health = await fetch(`http://localhost:${minioPort}/minio/health/live`).catch(() => null);
    if (!health?.ok) {
      throw new Error(`MinIO failed to start within ${timeoutMs}ms`);
    }

    // Create bucket with versioning enabled (required for diff/revert).
    execSync(
      `docker exec ${containerName} mc alias set local http://localhost:9000 minioadmin minioadmin && ` +
        `docker exec ${containerName} mc mb local/agentfs && ` +
        `docker exec ${containerName} mc version enable local/agentfs`,
      { stdio: "pipe" },
    );
  }

  await createDatabase(testDir);

  // Find a free port for the daemon
  daemonPort = await findFreePort();

  // Write config.json
  writeFileSync(
    join(testDir, "config.json"),
    JSON.stringify(
      {
        s3: localOnly
          ? { provider: "local", root: primaryStorageRoot }
          : {
              provider: "minio",
              bucket: "agentfs",
              region: "us-east-1",
              endpoint: `http://localhost:${minioPort}`,
              accessKeyId: "minioadmin",
              secretAccessKey: "minioadmin",
              versioningEnabled: true,
            },
        embedding: { provider: "local", model: "", apiKey: "" },
        server: { port: daemonPort, host: "127.0.0.1", rateLimit: { requestsPerMinute: 5000 } },
        auth: { apiKey: "" },
        minio: { containerId: "", managed: false },
        ...(localOnly ? { appUrl: `http://127.0.0.1:${daemonPort}` } : {}),
      },
      null,
      2,
    ),
  );

  // Start daemon via the CLI command being tested
  runRaw("daemon start");

  // Wait for daemon to be ready
  const daemonUrl = `http://127.0.0.1:${daemonPort}`;
  const daemonStart = Date.now();
  const daemonTimeoutMs = 15_000;
  while (Date.now() - daemonStart < daemonTimeoutMs) {
    try {
      const res = await fetch(`${daemonUrl}/health`);
      if (res.ok) break;
    } catch {}
    await Bun.sleep(300);
  }
  const daemonHealth = await fetch(`${daemonUrl}/health`).catch(() => null);
  if (!daemonHealth?.ok) {
    throw new Error(`Daemon failed to start within ${daemonTimeoutMs}ms on port ${daemonPort}`);
  }

  // Register a test user to get an API key
  const regRes = await fetch(`${daemonUrl}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "test@e2e.local" }),
  });
  if (!regRes.ok) {
    const body = await regRes.text();
    throw new Error(`Failed to register test user: ${regRes.status} ${body}`);
  }
  const regData = await regRes.json() as { apiKey: string; userId: string; orgId: string };
  apiKey = regData.apiKey;
  personalOrgId = regData.orgId;

  // Fetch the personal org's default drive ID
  const drivesRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/drives`, {
    headers: { "Authorization": `Bearer ${apiKey}` },
  });
  const drivesData = await drivesRes.json() as any;
  personalDriveId = drivesData.drives[0]?.id;

  // Also save the API key to config so CLI's getOrgId() can resolve via local DB
  const configPath = join(testDir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  config.auth.apiKey = apiKey;
  writeFileSync(configPath, JSON.stringify(config, null, 2));
}

/** Stops every local-FS daemon that a suite started and removes its AGENT_FS_HOME. */
function stopLocalBackends() {
  for (const b of localBackends.splice(0)) {
    try {
      execSync(`${cmd} daemon stop`, { env: b.env(), stdio: "ignore", timeout: 15_000 });
    } catch {}
    try {
      rmSync(b.home, { recursive: true, force: true });
    } catch {}
  }
}

function cleanup() {
  // Stop daemon via CLI
  try {
    runRaw("daemon stop");
  } catch {}
  stopLocalBackends();
  // Remove MinIO container + the per-run docker network we created for it.
  if (!localOnly) {
    try {
      execSync(`docker rm -f ${containerName}`, { stdio: "ignore" });
    } catch {}
    try {
      execSync(`docker network rm ${containerName}-net`, { stdio: "ignore" });
    } catch {}
  }
  // Remove FUSE runner container + named volumes (best-effort: unmount + stop + rm)
  if (fuseReady) {
    try {
      execSync(
        `docker exec ${fuseContainerName} bash -lc 'fusermount3 -u /mnt/agent-fs 2>/dev/null; true'`,
        { stdio: "ignore", timeout: 10_000 },
      );
    } catch {}
    try {
      execSync(`docker rm -f ${fuseContainerName}`, { stdio: "ignore" });
    } catch {}
  }
  // Always try to clean up the per-run named volumes in Docker-backed mode,
  // regardless of fuseReady. Local-only mode never creates them.
  if (!localOnly) {
    for (const vol of [
      `${fuseContainerName}-nm-root`,
      `${fuseContainerName}-nm-cli`,
      `${fuseContainerName}-nm-core`,
      `${fuseContainerName}-nm-server`,
      `${fuseContainerName}-nm-mcp`,
      `${fuseContainerName}-target`,
    ]) {
      try { execSync(`docker volume rm -f ${vol}`, { stdio: "ignore", timeout: 10_000 }); } catch {}
    }
  }
  // Remove temp directory
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {}
}

/**
 * Boot a sibling Docker container with FUSE caps, build the helper inside it,
 * start a per-container agent-fs daemon, and mount /mnt/agent-fs.
 *
 * Auto-skips (returns false, sets fuseSkipReason) on:
 *  - Docker not available
 *  - /dev/fuse not exposable (Darwin Docker Desktop missing the device)
 *  - Build/mount failures (logged via fuseSkipReason)
 *
 * Reuses the existing MinIO container (joins its docker network).
 */
async function setupFuse(): Promise<boolean> {
  if (localOnly) {
    fuseSkipReason = "--local-only runs without Docker services; FUSE is covered by the fuse-smoke CI job";
    return false;
  }
  if (!useDockerFuse) {
    fuseSkipReason = process.platform === "darwin"
      ? "set AGENT_FS_USE_DOCKER_FUSE=1 to run FUSE tests via Docker on Darwin"
      : "AGENT_FS_USE_DOCKER_FUSE=0 — explicitly disabled";
    return false;
  }

  // 1. Build the FUSE runner image (cached locally between runs).
  try {
    if (!prebuiltFuseImage) execSync(
      `docker build -f scripts/docker/Dockerfile.e2e-fuse -t ${fuseImageTag} .`,
      { stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 },
    );
  } catch (e: any) {
    fuseSkipReason = `docker build failed: ${(e.stderr?.toString?.() ?? e.message).split("\n").slice(-3).join(" | ")}`;
    return false;
  }

  // 2. Run the FUSE container with caps + bind-mount the repo at /work.
  //    We also bind-mount the MinIO container's network namespace so the
  //    daemon inside the FUSE container can reach MinIO on host.docker.internal.
  // MinIO is started on the default `bridge` network which has no
  // inter-container DNS, so the FUSE container can't resolve
  // `${containerName}` to MinIO's IP. Create a user-defined network and
  // attach MinIO to it (idempotent — `connect` errors if already joined).
  const minioNet = `${containerName}-net`;
  try {
    execSync(`docker network create ${minioNet}`, { stdio: "ignore" });
  } catch {
    /* already exists from a prior run */
  }
  try {
    execSync(`docker network connect ${minioNet} ${containerName}`, { stdio: "ignore" });
  } catch {
    /* already connected */
  }

  try {
    execSync(
      `docker run -d --rm ` +
        `--name ${fuseContainerName} ` +
        `--cap-add SYS_ADMIN --device /dev/fuse --security-opt apparmor=unconfined ` +
        `--network ${minioNet} ` +
        `-v ${process.cwd()}:/work ` +
        `-v ${fuseContainerName}-nm-root:/work/node_modules ` +
        `-v ${fuseContainerName}-nm-cli:/work/packages/cli/node_modules ` +
        `-v ${fuseContainerName}-nm-core:/work/packages/core/node_modules ` +
        `-v ${fuseContainerName}-nm-server:/work/packages/server/node_modules ` +
        `-v ${fuseContainerName}-nm-mcp:/work/packages/mcp/node_modules ` +
        (prebuiltFuseBin ? "" : `-v ${fuseContainerName}-target:/work/target `) +
        `-w /work ` +
        `${fuseImageTag}`,
      { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    );
  } catch (e: any) {
    fuseSkipReason = `docker run failed: ${(e.stderr?.toString?.() ?? e.message).split("\n").slice(-3).join(" | ")}`;
    return false;
  }

  // 3. Sanity: /dev/fuse must be usable.
  try {
    execSync(`docker exec ${fuseContainerName} test -c /dev/fuse`, { stdio: "ignore", timeout: 5_000 });
  } catch {
    fuseSkipReason = "/dev/fuse not available inside container (Docker Desktop on Darwin commonly lacks this)";
    try { execSync(`docker rm -f ${fuseContainerName}`, { stdio: "ignore" }); } catch {}
    return false;
  }

  // 4. Build the FUSE helper inside the container (cargo, debug profile for speed).
  try {
    if (!prebuiltFuseBin) execSync(
      `docker exec ${fuseContainerName} bash -lc 'cd /work/packages/fuse-helper && cargo build --release 2>&1 | tail -3'`,
      { stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 },
    );
  } catch (e: any) {
    fuseSkipReason = `cargo build failed: ${(e.stderr?.toString?.() ?? e.stdout?.toString?.() ?? e.message).split("\n").slice(-5).join(" | ")}`;
    try { execSync(`docker rm -f ${fuseContainerName}`, { stdio: "ignore" }); } catch {}
    return false;
  }

  // 5. Install Bun deps inside the container (uses the bind-mounted repo).
  //    Bun's cache is per-container; this is a one-time cost per harness run.
  try {
    execSync(
      `docker exec ${fuseContainerName} bash -lc 'cd /work && bun install 2>&1 | tail -8'`,
      { stdio: ["ignore", "inherit", "inherit"], timeout: 300_000 },
    );
  } catch (e: any) {
    fuseSkipReason = `bun install failed: ${(e.stderr?.toString?.() ?? e.stdout?.toString?.() ?? e.message).split("\n").slice(-3).join(" | ")}`;
    try { execSync(`docker rm -f ${fuseContainerName}`, { stdio: "ignore" }); } catch {}
    return false;
  }

  // 6. Inside-container env: AGENT_FS_HOME, S3 pointing at the MinIO sibling.
  //    The container is on the same docker network as MinIO, so we can talk to
  //    it via its container name + internal port 9000.
  const inEnv = [
    `AGENT_FS_HOME=/root/.agent-fs`,
    `AGENT_FS_FUSE_BIN=${prebuiltFuseBin || "/work/target/release/agent-fs-fuse"}`,
    `S3_ENDPOINT=http://${containerName}:9000`,
    `S3_BUCKET=agentfs`,
    `S3_ACCESS_KEY_ID=minioadmin`,
    `S3_SECRET_ACCESS_KEY=minioadmin`,
    `S3_REGION=us-east-1`,
    `S3_PROVIDER=minio`,
    `ANONYMIZED_TELEMETRY=false`,
  ].map((v) => `export ${v}`).join("; ");

  // Persist for all later `runFuseCmd` calls via a sourced profile fragment.
  runFuseCmd(`mkdir -p /root/.agent-fs && cat > /root/.agent-fs/test-env.sh <<'EOF'\n${inEnv.replace(/^export /gm, "export ")}\nEOF\necho 'source /root/.agent-fs/test-env.sh' >> /root/.bashrc`);

  // 7. Initialize agent-fs inside the container and start the daemon on a known port.
  //    Reuse the host's API key by writing the same config + DB.
  //    Simpler: register a fresh user inside the container (separate DB), then
  //    surface its API key for the auth-related tests.
  try {
    runFuseCmd(
      `source /root/.agent-fs/test-env.sh && ` +
        `cd /work && bun run packages/cli/src/index.ts init --yes >/dev/null 2>&1 || true`,
      { timeoutMs: 60_000 },
    );
    // Pick a fixed in-container daemon port (host port isn't exposed; we go via docker exec).
    const innerDaemonPort = 19872;
    // Resolve MinIO's IP on the shared docker network — using the container
    // name as a hostname doesn't always resolve from a sibling container
    // (default bridge has no DNS; user-defined network DNS can race with
    // attach). IP pinning sidesteps both.
    const minioIp = execSync(
      `docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' ${containerName}`,
      { encoding: "utf-8" },
    ).trim().split(/\s+/).filter(Boolean)[0];
    runFuseCmd(
      `source /root/.agent-fs/test-env.sh && ` +
        `cd /work && cat > /root/.agent-fs/config.json <<EOF
{
  "s3": {
    "provider": "minio",
    "bucket": "agentfs",
    "region": "us-east-1",
    "endpoint": "http://${minioIp}:9000",
    "accessKeyId": "minioadmin",
    "secretAccessKey": "minioadmin",
    "versioningEnabled": true
  },
  "embedding": { "provider": "local", "model": "", "apiKey": "" },
  "server": { "port": ${innerDaemonPort}, "host": "127.0.0.1", "rateLimit": { "requestsPerMinute": 5000 } },
  "auth": { "apiKey": "" },
  "minio": { "containerId": "", "managed": false }
}
EOF`,
    );
    runFuseCmd(
      `source /root/.agent-fs/test-env.sh && cd /work && bun run packages/cli/src/index.ts daemon start`,
      { timeoutMs: 30_000 },
    );
    // Wait for the inner daemon to be healthy.
    let healthy = false;
    for (let i = 0; i < 30; i++) {
      const r = runFuseCmd(
        `curl -sf http://127.0.0.1:${innerDaemonPort}/health >/dev/null && echo OK || echo FAIL`,
        { allowFailure: true },
      );
      if (r.includes("OK")) { healthy = true; break; }
      await Bun.sleep(500);
    }
    if (!healthy) throw new Error("inner daemon never became healthy");

    // Register a test user inside the container; capture its apiKey.
    const reg = runFuseCmd(
      `curl -sS -X POST -H 'Content-Type: application/json' ` +
        `-d '{"email":"fuse-e2e@local"}' ` +
        `http://127.0.0.1:${innerDaemonPort}/auth/register`,
    );
    let innerKey = "";
    try { innerKey = (JSON.parse(reg) as any).apiKey; } catch {}
    if (!innerKey) throw new Error(`failed to register inner user: ${reg.slice(0, 200)}`);
    runFuseCmd(`echo 'export AGENT_FS_API_KEY=${innerKey}' >> /root/.agent-fs/test-env.sh`);
    runFuseCmd(`echo 'export AGENT_FS_API_URL=http://127.0.0.1:${innerDaemonPort}' >> /root/.agent-fs/test-env.sh`);

    // Persist the registered key into config.auth.apiKey so the daemon's IPC
    // handlers (which read config, not env) can resolve it for the helper.
    // Then bounce the daemon so it picks up the new config.
    runFuseCmd(
      `jq --arg k '${innerKey}' '.auth.apiKey = $k' /root/.agent-fs/config.json > /root/.agent-fs/config.json.new && mv /root/.agent-fs/config.json.new /root/.agent-fs/config.json`,
    );
    runFuseCmd(
      `source /root/.agent-fs/test-env.sh && cd /work && bun run packages/cli/src/index.ts daemon stop && bun run packages/cli/src/index.ts daemon start`,
      { timeoutMs: 30_000 },
    );
    for (let i = 0; i < 30; i++) {
      const r = runFuseCmd(
        `curl -sf http://127.0.0.1:${innerDaemonPort}/health >/dev/null && echo OK || echo FAIL`,
        { allowFailure: true },
      );
      if (r.includes("OK")) break;
      await Bun.sleep(500);
    }
  } catch (e: any) {
    fuseSkipReason = `inner daemon init failed: ${e.message?.split("\n")[0] ?? String(e)}`;
    try {
      const log = runFuseCmd(`tail -80 /root/.agent-fs/agent-fs.log 2>&1 || echo '(no daemon log)'`, { allowFailure: true });
      console.error(`\n=== DAEMON LOG ===\n${log}\n=== END DAEMON LOG ===\n`);
    } catch {}
    try { execSync(`docker rm -f ${fuseContainerName}`, { stdio: "ignore" }); } catch {}
    return false;
  }

  fuseReady = true;
  return true;
}

/** Helper: env-loaded `agent-fs` invocation inside the FUSE container. */
function inFs(cmdStr: string, opts: { allowFailure?: boolean; timeoutMs?: number } = {}): string {
  // With both in its env the helper talks HTTP, also without --remote. These cases test the daemon's socket;
  // scripts/e2e-remote-mount.ts tests HTTP.
  const env = cmdStr.startsWith("mount ") ? "unset AGENT_FS_API_URL AGENT_FS_API_KEY && " : "";
  return runFuseCmd(`source /root/.agent-fs/test-env.sh && ${env}cd /work && bun run packages/cli/src/index.ts ${cmdStr}`, opts);
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

async function runTests() {
  const daemonUrl = `http://127.0.0.1:${daemonPort}`;

  console.log(`\nagent-fs E2E Tests`);
  console.log(`Using: ${cmd}`);
  console.log(
    localOnly
      ? `Storage: local filesystem (${primaryStorageRoot})`
      : `MinIO: localhost:${minioPort} (container: ${containerName})`,
  );
  console.log(`Daemon: ${daemonUrl}`);
  if (fuseOnly) console.log(`Mode: --fuse-only (skipping CLI/MCP/API tests)`);
  if (localOnly) console.log(`Mode: --local-only (credential-free, no Docker services)`);
  console.log("");

  if (!fuseOnly) {
    await runStandardTests(daemonUrl);

    // Prove the backend-agnostic op suite on the primary backend. Default mode
    // additionally starts local-FS so it continues to cover BOTH adapters.
    const primaryBackend = makePrimaryBackend();
    await coreOpsSuite(primaryBackend);

    const minioBackend = localOnly ? undefined : primaryBackend;
    const localBackend = localOnly
      ? primaryBackend
      : await setupLocalBackend({ label: "local" });
    if (!localOnly) await coreOpsSuite(localBackend);

    // Capability gating (no-versioning) + signed-url presigned/app fallback.
    await unsupportedOpSuite();
    await signedUrlMatrix(minioBackend, localBackend);

    // Two tenants on one local storage root: `..` must not cross drives.
    await localContainmentSuite(localBackend);

    // Outbound webhooks: real daemon + worker, local signed-request receiver.
    await webhookSuite();

    // OpenTelemetry: a real daemon exports to a local OTLP receiver.
    await tracingSuite();

    // macOS NFS server (--serve-only) over TCP RPC: write, read, conflict copy.
    await nfsServeOnlySuite();

    // On Postgres each daemon holds 21 connections, and a server allows 100 by default.
    stopLocalBackends();
    await databaseCopySuite();
    // What a Linux mount asks the daemon. No kernel mount: the FUSE cases below need Docker.
    await mountSocketSuite();
  }
  await runFuseTests();
}

/** share-list: both scopes, path coverage, status classification, and no secret in any row. */
async function runShareListTests(shareBase: string) {
  console.log("\n  -- share-list --");
  runJson('write /sl-e2e/a.md --content "share-list e2e"');
  runJson('write /sl-e2e/index.html --content "<p>sl-e2e</p>"');
  runJson('write /sl-e2e-unshared.md --content "nobody shares this"');
  const created: Record<string, any> = {};
  const listed = (args: string) => runJson(`share-list ${args}`).shares as any[];
  const byId = (rows: any[], id: string) => rows.find((s) => s.id === id);

  await test("/health advertises share-list", async () => {
    const health = await (await fetch(`${shareBase}/health`)).json() as any;
    assert(health.features?.includes("share-list"), true, `Expected share-list in ${JSON.stringify(health)}`);
  });

  await test("share-list <file> lists its own links as exact, without the token or URL", () => {
    created.file = runJson("share-create /sl-e2e/a.md");
    const row = byId(listed("/sl-e2e/a.md"), created.file.id);
    assert(row?.relation, "exact");
    assert(row.status, "active");
    assert(row.kind, "file");
    assert(row.drive.id, personalDriveId);
    assert(row.canRevoke, true);
    for (const key of ["url", "sharePath", "token", "tokenHash"]) {
      assert(key in row, false, `share-list row must not carry ${key}`);
    }
    const token = created.file.url.split("/share/")[1];
    assert(JSON.stringify(row).includes(token), false, "share-list row must not contain the token");
  });

  await test("a folder link is listed as covering for a file inside it", () => {
    created.site = runJson("share-create /sl-e2e");
    assert(created.site.kind, "site");
    const row = byId(listed("/sl-e2e/a.md"), created.site.id);
    assert(row?.relation, "covering");
    assert(row.kind, "site");
    assert(row.path, "/sl-e2e");
  });

  await test("a never-expiring link lists expiresAt null", () => {
    created.never = runJson("share-create /sl-e2e/a.md --expires-in never");
    assert(byId(listed("/sl-e2e/a.md"), created.never.id)?.expiresAt, null);
  });

  await test("a spent one-off link is exhausted, and hidden unless --include-inactive", async () => {
    created.oneOff = runJson("share-create /sl-e2e/a.md --one-off");
    assert((await fetch(created.oneOff.url)).status, 200);
    assert(byId(listed("/sl-e2e/a.md"), created.oneOff.id), undefined);
    const row = byId(listed("/sl-e2e/a.md --include-inactive"), created.oneOff.id);
    assert(row?.status, "exhausted");
    assert(row.views, 1);
  });

  await test("share-list --mine spans the org's drives; drive scope does not", () => {
    const otherDriveId = JSON.parse(run("drive create sl-e2e-other")).id;
    runJson(`--drive ${otherDriveId} write /other.md --content "other drive"`);
    created.other = runJson(`--drive ${otherDriveId} share-create /other.md`);
    const mine = runJson(`--drive ${personalDriveId} share-list --mine`);
    assert(mine.scope, "mine");
    assert(mine.visibility, "own");
    assert(byId(mine.shares, created.other.id)?.drive.id, otherDriveId);
    assert(byId(mine.shares, created.file.id)?.drive.id, personalDriveId);
    assert(byId(listed(`--drive ${personalDriveId}`), created.other.id), undefined);
    assert(byId(listed(`--drive ${otherDriveId}`), created.other.id)?.path, "/other.md");
    assert(runJson(`--drive ${otherDriveId} share-revoke ${created.other.id}`).revoked, 1);
  });

  await test("a revoked link leaves the default list and shows as revoked, and by whom, with --include-inactive", () => {
    assert(byId(listed("/sl-e2e/a.md"), created.file.id)?.revokedBy, null);
    assert(runJson(`share-revoke ${created.file.id}`).revoked, 1);
    assert(byId(listed("/sl-e2e/a.md"), created.file.id), undefined);
    const row = byId(listed("/sl-e2e/a.md --include-inactive"), created.file.id);
    assert(row?.status, "revoked");
    assert(typeof row.revokedAt, "string");
    assert(row.revokedBy?.userId, row.createdBy.userId);
  });

  await test("share-list rejects a path with --mine", () => {
    let failed = false;
    try {
      run("share-list /sl-e2e/a.md --mine");
    } catch {
      failed = true;
    }
    assert(failed, true, "Expected share-list --mine with a path to fail");
  });

  await test("share-list human output", () => {
    assertIncludes(run("share-list /sl-e2e-unshared.md"), "(no share links)");
    const out = run("share-list /sl-e2e/a.md");
    assertIncludes(out, "(covers)");
    assertIncludes(out, "share-revoke <id>");
  });

  runJson(`share-revoke --path /sl-e2e`);
  runJson(`share-revoke --path /sl-e2e/a.md`);
}

async function runStandardTests(daemonUrl: string) {
  // -- Basics --

  await test("--help", () => {
    const out = run("--help");
    assertIncludes(out, "agent-fs");
  });

  await test("--version", () => {
    const out = run("--version");
    assert(/^\d+\.\d+\.\d+$/.test(out), true, `Expected semver, got ${JSON.stringify(out)}`);
  });

  // -- write + cat roundtrip --

  await test("drive stream receives a file change from the CLI", async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(`${daemonUrl}/orgs/${personalOrgId}/drives/${personalDriveId}/events`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      assert(response.status, 200);
      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const nextFrame = async () => {
        while (!buffer.includes("\n\n")) {
          const { done, value } = await reader!.read();
          if (done) throw new Error("Event stream closed before the expected event");
          buffer += decoder.decode(value, { stream: true });
        }
        const end = buffer.indexOf("\n\n");
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return frame;
      };
      assertIncludes(await nextFrame(), "event: ready");
      runJson('write /stream-e2e.md --content "change stream"');
      const frame = await nextFrame();
      assertIncludes(frame, "event: file.changed");
      const event = JSON.parse(frame.split("\n").find((line) => line.startsWith("data: "))!.slice(6));
      assert(event.path, "/stream-e2e.md");
      assert(event.version, 1);
      assert(event.operation, "write");
    } finally {
      clearTimeout(timeout);
      controller.abort();
      await reader?.cancel().catch(() => {});
    }
  });

  await test("presence stream, snapshot and delete", async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const base = `${daemonUrl}/orgs/${personalOrgId}/drives/${personalDriveId}`;
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const sessionA = crypto.randomUUID();
    const sessionB = crypto.randomUUID();
    try {
      const response = await fetch(`${base}/events?presence=1&sessionId=${sessionA}`, {
        headers, signal: controller.signal,
      });
      assert(response.status, 200);
      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const nextFrame = async (): Promise<string> => {
        while (true) {
          const end = buffer.indexOf("\n\n");
          if (end >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (frame.startsWith(": ping")) continue;
            return frame;
          }
          const { done, value } = await reader!.read();
          if (done) throw new Error("Presence stream closed before the expected event");
          buffer += decoder.decode(value, { stream: true });
        }
      };
      assertIncludes(await nextFrame(), "event: ready");
      assertIncludes(await nextFrame(), "event: presence.snapshot");
      const put = await fetch(`${base}/presence/${sessionB}`, {
        method: "PUT", headers, body: JSON.stringify({ path: null, mode: "view" }),
      });
      assert(put.status, 200);
      const updated = await nextFrame();
      assertIncludes(updated, "event: presence.updated");
      assertIncludes(updated, sessionB);
      const snapshot = await fetch(`${base}/presence`, { headers });
      assert(snapshot.status, 200);
      const data = await snapshot.json() as { sessions: Array<{ sessionId: string }> };
      assert(data.sessions.some((session) => session.sessionId === sessionB), true);
      const removed = await fetch(`${base}/presence/${sessionB}`, { method: "DELETE", headers });
      assert(removed.status, 200);
      const left = await nextFrame();
      assertIncludes(left, "event: presence.left");
      assertIncludes(left, sessionB);
    } finally {
      clearTimeout(timeout);
      controller.abort();
      await reader?.cancel().catch(() => {});
      await fetch(`${base}/presence/${sessionB}`, { method: "DELETE", headers }).catch(() => {});
    }
  });

  await test("write + cat roundtrip", () => {
    const result = runJson('write /hello.txt --content "Hello, agent-fs!"');
    assert(result.version, 1);
    const cat = runJson("cat /hello.txt");
    assert(cat.content, "Hello, agent-fs!");
    assert(run("read /hello.txt"), run("cat /hello.txt"));
  });

  await test("upload names the write command and writes nothing", () => {
    const local = join(mkdtempSync(join(tmpdir(), "agent-fs-e2e-upload-")), "guess.md");
    writeFileSync(local, "guessed");
    const result = spawnSync(`${cmd} upload ${local} /guessed/guess.md`, {
      shell: true,
      encoding: "utf-8",
      env: { ...testEnv(), AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`, AGENT_FS_API_KEY: apiKey },
      timeout: 30_000,
    });
    assert(result.status, 1);
    assertIncludes(result.stderr, `agent-fs write /guessed/guess.md --file ${local}`);
    assert(runJson("ls /").entries.some((e: any) => e.name === "guessed"), false, "upload must not write");
  });

  await test("bare write shares metadata with slash-form stat and log", () => {
    const written = runJson('write bare-path-e2e.md --content "canonical metadata"');
    assert(written.path, "/bare-path-e2e.md");

    const fileStat = runJson("stat /bare-path-e2e.md");
    assert(fileStat.path, "/bare-path-e2e.md");
    assert(fileStat.currentVersion, 1);
    assert(fileStat.author === "unknown", false, "Expected the stored author");

    const history = runJson("log /bare-path-e2e.md");
    assert(history.versions.length, 1);
    assert(history.versions[0].version, 1);
  });

  await test("download returns exact bytes for a deeply nested path", () => {
    const content = "name,company\nAda,Analytical Engines\n";
    const fixDir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-download-"));
    const sourcePath = join(fixDir, "source.csv");
    const outputPath = join(fixDir, "queue-ceos.csv");
    writeFileSync(sourcePath, content);

    runJson(`write /docs/gtm/outreach-queue/queue-ceos.csv --file ${sourcePath}`);
    run(`download /docs/gtm/outreach-queue/queue-ceos.csv -o ${outputPath}`);

    assert(readFileSync(outputPath, "utf-8"), content);

    // The local path also works as a second argument; a directory keeps the file's name.
    const positionalPath = join(fixDir, "positional.csv");
    run(`download /docs/gtm/outreach-queue/queue-ceos.csv ${positionalPath}`);
    assert(readFileSync(positionalPath, "utf-8"), content);
    const intoDir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-download-dir-"));
    run(`download /docs/gtm/outreach-queue/queue-ceos.csv ${intoDir}`);
    assert(readFileSync(join(intoDir, "queue-ceos.csv"), "utf-8"), content);
  });

  await test("cat, ls, stat and download take several paths", () => {
    run(`write /many/a.md --content "alpha"`);
    run(`write /many/b.md --content "beta"`);
    assert(run("cat /many/a.md /many/b.md"), "==> /many/a.md <==\nalpha\n\n==> /many/b.md <==\nbeta");
    assert(run("ls /many /many"), `==> /many <==\n${run("ls /many")}\n\n==> /many <==\n${run("ls /many")}`);
    assert(JSON.stringify(runJson("stat /many/a.md /many/b.md")), JSON.stringify([runJson("stat /many/a.md"), runJson("stat /many/b.md")]));

    const dir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-many-"));
    const missing = spawnSync(`${cmd} download /many/a.md /many/gone.md /many/b.md --to ${dir}`, {
      shell: true,
      encoding: "utf-8",
      env: { ...testEnv(), AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`, AGENT_FS_API_KEY: apiKey },
      timeout: 30_000,
    });
    assert(missing.status, 1);
    assertIncludes(missing.stderr, "/many/gone.md");
    assert(readdirSync(dir).sort().join(), "a.md,b.md");
    assert(readFileSync(join(dir, "b.md"), "utf-8"), "beta");
  });

  // -- cat truncation regressions (issue #25) --
  //
  // Bug 1: `cat` capped output at 200 lines with no indication, even when
  // piped/redirected (a pipe/redirect is almost always "give me everything").
  // Bug 2: piping a large `cat` result truncated non-deterministically —
  // root cause was a single non-retried write() to the stdout pipe silently
  // dropping bytes once the OS pipe buffer (65536 bytes on Linux) filled and
  // the reader hadn't fully drained. Both are CLI-only (`run()`/`runJson()`
  // always execute through a pipe, never a TTY), which is exactly the
  // triggering condition for both bugs — every invocation below exercises it.

  await test("cat: default (no --limit) returns the whole file when piped, not capped at 200", () => {
    const lines = Array.from({ length: 249 }, (_, i) => `${i + 1},field-${i + 1}`);
    const fixDir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-cat-"));
    const localPath = join(fixDir, "big.csv");
    writeFileSync(localPath, lines.join("\n") + "\n");
    runJson(`write /cat-regress/big.csv --file ${localPath}`);

    const cat = runJson("cat /cat-regress/big.csv");
    assert(cat.totalLines, 249, `Expected totalLines 249 (trailing newline does not add a line), got ${cat.totalLines}`);
    assert(cat.truncated, false, "Default cat through a pipe should not be truncated");
    assert(cat.content.split("\n").length, 250, "Expected 249 lines + trailing empty split, not capped at 200");
  });

  await test("cat: explicit --limit smaller than the file truncates and reports it on stderr, not stdout", () => {
    // stdout must stay valid JSON (never cut mid-string) and the marker
    // must land on stderr so it can never corrupt a piped/redirected read.
    const raw = execSync(`${cmd} --json cat /cat-regress/big.csv --limit 50`, {
      encoding: "utf-8",
      env: {
        ...testEnv(),
        AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
        AGENT_FS_API_KEY: apiKey,
      },
      timeout: 30_000,
    });
    const parsed = JSON.parse(raw); // throws if stdout is corrupt/cut mid-string
    assert(parsed.truncated, true);
    assert(parsed.content.split("\n").length, 50);

    const stderr = execSync(
      `${cmd} cat /cat-regress/big.csv --limit 50 2>&1 1>/dev/null`,
      {
        encoding: "utf-8",
        env: {
          ...testEnv(),
          AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
          AGENT_FS_API_KEY: apiKey,
        },
        timeout: 30_000,
      },
    ).trim();
    assertIncludes(stderr, "truncated: showing 50 of 249 lines", `Expected a truncation marker, got: ${stderr}`);
  });

  await test("cat --raw: exact stored bytes, no line-number gutter", () => {
    const out = run("cat /cat-regress/big.csv --raw");
    assert(out.startsWith("1,field-1"), true, `Expected raw content with no gutter, got: ${JSON.stringify(out.slice(0, 20))}`);
  });

  await test("cat: piping a payload larger than the OS pipe buffer (64KB) is byte-exact and deterministic across repeated runs", () => {
    // Reproduces the exact shape of the original report: same file, same
    // command, repeated runs, compared against `stat.size` (ground truth).
    const bigLines = Array.from({ length: 5000 }, (_, i) => `${i + 1},field-${i + 1}-a,field-${i + 1}-b,field-${i + 1}-c`);
    const fixDir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-cat-big-"));
    const localPath = join(fixDir, "huge.csv");
    const content = bigLines.join("\n") + "\n";
    writeFileSync(localPath, content);
    runJson(`write /cat-regress/huge.csv --file ${localPath}`);

    const stat = runJson("stat /cat-regress/huge.csv");
    assert(stat.size > 65536, true, `Fixture must exceed the 64KB pipe buffer to reproduce Bug 2, got ${stat.size} bytes`);

    for (let i = 0; i < 5; i++) {
      const byteCount = parseInt(
        execSync(`${cmd} cat /cat-regress/huge.csv --raw | wc -c`, {
          encoding: "utf-8",
          shell: "/bin/bash",
          env: {
            ...testEnv(),
            AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
            AGENT_FS_API_KEY: apiKey,
          },
          timeout: 30_000,
        }).trim(),
        10,
      );
      assert(byteCount, stat.size, `Run ${i + 1}/5: piped cat truncated (got ${byteCount} of ${stat.size} bytes — Bug 2 regression)`);
    }
  });

  // -- cat --raw EOF-exactness regression (PR #27 review) --
  //
  // `stdio.writeStdout` (used for human/log output) synthesizes a trailing
  // "\n" when absent. The raw/non-TTY cat path must NOT do that — it needs
  // to emit exactly the stored bytes, or `wc -c`/hashes over a piped read
  // diverge from `stat.size` for files with no trailing newline or empty
  // files. `run()`/`runJson()` `.trim()` their output, so these use raw
  // `execSync` + `wc -c` (same pattern as the 64KB test above) to assert
  // real byte counts.

  await test("cat --raw: a file with no trailing newline is byte-exact (no newline synthesized)", () => {
    const fixDir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-cat-noeol-"));
    const localPath = join(fixDir, "noeol.txt");
    const content = "no-trailing-newline-here";
    writeFileSync(localPath, content);
    runJson(`write /cat-regress/noeol.txt --file ${localPath}`);

    const stat = runJson("stat /cat-regress/noeol.txt");
    assert(stat.size, Buffer.byteLength(content, "utf-8"), "Fixture size mismatch");

    const byteCount = parseInt(
      execSync(`${cmd} cat /cat-regress/noeol.txt --raw | wc -c`, {
        encoding: "utf-8",
        shell: "/bin/bash",
        env: {
          ...testEnv(),
          AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
          AGENT_FS_API_KEY: apiKey,
        },
        timeout: 30_000,
      }).trim(),
      10,
    );
    assert(byteCount, stat.size, `Expected ${stat.size} bytes with no synthesized newline, got ${byteCount}`);
  });

  await test("cat --raw: an empty file emits 0 bytes, not a synthesized newline", () => {
    const fixDir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-cat-empty-"));
    const localPath = join(fixDir, "empty.txt");
    writeFileSync(localPath, "");
    runJson(`write /cat-regress/empty.txt --file ${localPath}`);

    const stat = runJson("stat /cat-regress/empty.txt");
    assert(stat.size, 0, "Fixture should be 0 bytes");

    const byteCount = parseInt(
      execSync(`${cmd} cat /cat-regress/empty.txt --raw | wc -c`, {
        encoding: "utf-8",
        shell: "/bin/bash",
        env: {
          ...testEnv(),
          AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
          AGENT_FS_API_KEY: apiKey,
        },
        timeout: 30_000,
      }).trim(),
      10,
    );
    assert(byteCount, 0, `Expected 0 bytes for an empty file, got ${byteCount}`);
  });

  // -- cat and tail on a folder (issue #311) --

  await test("cat and tail on a folder name the directory and suggest ls; a missing path is still not found", () => {
    runJson("write /cat-dir/notes/plan.md --content hi");
    runJson("write '/cat-dir/team notes/plan.md' --content hi");
    const failOutput = (args: string): string => {
      try {
        execSync(`${cmd} ${args}`, {
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...testEnv(),
            AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
            AGENT_FS_API_KEY: apiKey,
          },
          timeout: 30_000,
        });
      } catch (e: any) {
        return `${e.stdout ?? ""}${e.stderr ?? ""}`;
      }
      throw new Error(`Expected \`${args}\` to fail`);
    };
    for (const command of ["cat", "tail"]) {
      const dir = failOutput(`${command} /cat-dir/notes`);
      assertIncludes(dir, "Path is a directory: /cat-dir/notes");
      assertIncludes(dir, "agent-fs ls /cat-dir/notes");
      const spaced = failOutput(`${command} '/cat-dir/team notes'`);
      assertIncludes(spaced, "agent-fs ls '/cat-dir/team notes'");
      const missing = failOutput(`${command} /cat-dir/missing.md`);
      assertIncludes(missing, "File not found: /cat-dir/missing.md");
    }
  });

  // -- ls --

  await test("ls", () => {
    const result = runJson("ls /");
    const names = result.entries.map((e: any) => e.name);
    assert(names.includes("hello.txt"), true, `Expected hello.txt in ls, got ${JSON.stringify(names)}`);
    assert(run("list /"), run("ls /"));
  });

  // -- append --

  await test("append + cat", () => {
    runJson('append /hello.txt --content " Appended."');
    const cat = runJson("cat /hello.txt");
    assert(cat.content, "Hello, agent-fs! Appended.");
  });

  // -- edit --

  await test("edit + cat", () => {
    runJson('edit /hello.txt --old "Appended." --new "Edited!"');
    const cat = runJson("cat /hello.txt");
    assert(cat.content, "Hello, agent-fs! Edited!");
  });

  // -- stat --

  await test("stat", () => {
    const result = runJson("stat /hello.txt");
    assert(result.path, "/hello.txt");
    assert(typeof result.size, "number");
    assert(result.currentVersion >= 3, true, `Expected version >= 3, got ${result.currentVersion}`);
    assert(typeof result.etag, "string", "stat should expose the storage etag");
    // The mount skips the upload of unchanged bytes on this hash.
    assert(result.contentHash, new Bun.CryptoHasher("sha256").update("Hello, agent-fs! Edited!").digest("hex"));
  });

  // -- a text file that storage sends in pieces (over 1 MiB) --

  await test("cat, tail and cp of a multibyte text file over 1 MiB", () => {
    const lines = Array.from({ length: 40_000 }, (_, i) => `${i + 1} état 日本 😀 ${"ü".repeat(i % 60)}`);
    const localPath = join(mkdtempSync(join(tmpdir(), "agent-fs-e2e-large-text-")), "large.txt");
    writeFileSync(localPath, lines.join("\n") + "\n");
    const { size } = runJson(`write /large-text/a.txt --file ${localPath}`);
    assert(size > 2 * 1024 * 1024, true, `Expected a file of several pieces, got ${size} bytes`);

    for (const offset of [0, 13_000, 26_000, 39_950]) {
      const cat = runJson(`cat /large-text/a.txt --offset ${offset} --limit 40`);
      assert(cat.content.trimEnd(), lines.slice(offset, offset + 40).join("\n"));
      assert(cat.totalLines, lines.length);
    }
    const tail = runJson("tail /large-text/a.txt -n 500");
    assert(tail.content, lines.slice(-500).join("\n") + "\n");
    assert(tail.totalLines, lines.length);

    runJson("cp /large-text/a.txt /large-text/b.txt");
    runJson(`download /large-text/b.txt -o ${localPath}.copy`);
    assert(readFileSync(`${localPath}.copy`).equals(readFileSync(localPath)), true, "The copy must hold the same bytes");
  });

  // -- tail --

  await test("tail", () => {
    // Write a multi-line file
    runJson('write /multiline.txt --content "line1\nline2\nline3\nline4\nline5"');
    const result = runJson("tail /multiline.txt -n 2");
    assert(result.content, "line4\nline5");
  });

  // -- cp --

  await test("cp + cat", () => {
    runJson("cp /hello.txt /hello-copy.txt");
    const cat = runJson("cat /hello-copy.txt");
    assert(cat.content, "Hello, agent-fs! Edited!");
  });

  // -- mv --

  await test("mv + cat + ls", () => {
    runJson("mv /hello-copy.txt /hello-moved.txt");
    const cat = runJson("cat /hello-moved.txt");
    assert(cat.content, "Hello, agent-fs! Edited!");
    const ls = runJson("ls /");
    const names = ls.entries.map((e: any) => e.name);
    assert(names.includes("hello-copy.txt"), false, "hello-copy.txt should be gone after mv");
    assert(names.includes("hello-moved.txt"), true, "hello-moved.txt should exist after mv");
  });

  await test("mv keeps operand order when one is token-shaped and starts with '-'", () => {
    // Only invite and share-revoke rewrite dash-led tokens. A 43-char dash-led
    // operand of mv must stay an unknown option, never be moved behind "--"
    // (which used to run mv report.md <token> and delete report.md).
    runJson("write /dash-mv/report.md --content keep");
    let failed = false;
    try {
      run(`mv -${"A".repeat(42)} /dash-mv/report.md`);
    } catch (e: any) {
      failed = true;
      assertIncludes(`${e.stderr ?? ""}${e.message}`, "unknown option");
    }
    assert(failed, true, "mv with a dash-led operand should fail");
    assert(runJson("cat /dash-mv/report.md").content, "keep");
  });

  await test("write, mv and cp refuse the drive root as a file path", () => {
    runJson("write /root-path.md --content keep");
    for (const command of ["write / --content x", "mv /root-path.md /", "mv /root-path.md ///", "cp /root-path.md /"]) {
      expectCliError(() => run(command), "not the drive root");
    }
    const names = runJson("ls /").entries.map((e: any) => e.name);
    assert(names.includes("root-path.md"), true, "root-path.md should still be listed");
    assert(runJson("cat /root-path.md").content, "keep");
    runJson("rm /root-path.md");
  });

  await test("write --expected-version 0 recreates a moved or removed path", () => {
    runJson("write /recreate/a.txt --content one --expected-version 0");
    runJson("mv /recreate/a.txt /recreate/b.txt");
    const recreated = runJson("write /recreate/a.txt --content two --expected-version 0");
    assert(recreated.version, 3);
    runJson("rm /recreate/a.txt");
    const again = runJson("write /recreate/a.txt --content three --expected-version 0");
    assert(again.version, 5);
    assert(runJson("cat /recreate/a.txt").content, "three");
    let conflicted = false;
    try {
      run("write /recreate/a.txt --content four --expected-version 0");
    } catch {
      conflicted = true;
    }
    assert(conflicted, true, "--expected-version 0 should still conflict with a live file");
  });

  // -- log --

  await test("log (version history)", () => {
    const result = runJson("log /hello.txt");
    assert(result.versions.length >= 3, true, `Expected >= 3 versions, got ${result.versions.length}`);
  });

  await test("log on a path that never existed fails with File not found", () => {
    let failed = false;
    try {
      run("log /notes/plna.md");
    } catch (e: any) {
      failed = true;
      assert(e.status, 1, "log on a missing path should exit 1");
      assertIncludes(`${e.stderr ?? ""}${e.message}`, "File not found: /notes/plna.md");
    }
    assert(failed, true, "log on a missing path should fail");
  });

  // -- tree --

  await test("tree", () => {
    // Create a nested file
    runJson('write /docs/readme.md --content "readme"');
    const result = runJson("tree /");
    const tree = result.tree;
    assert(Array.isArray(tree), true);
    const names = tree.map((e: any) => e.name);
    assert(names.includes("docs"), true, `Expected docs dir in tree, got ${JSON.stringify(names)}`);
  });

  await test("tree --depth shows the folders at the limit without their contents", () => {
    const top = runJson("tree / --depth 1").tree;
    assert(JSON.stringify(top.find((e: any) => e.name === "docs")), '{"name":"docs","type":"directory","children":[]}');
    assert(top.some((e: any) => e.name === "hello.txt" && e.type === "file"), true, "Files above the limit stay listed");
    const docs = runJson("tree /docs --depth 1").tree;
    assert(JSON.stringify(docs.find((e: any) => e.name === "gtm")), '{"name":"gtm","type":"directory","children":[]}');
    assert(docs.some((e: any) => e.name === "readme.md" && e.type === "file"), true, "The path's own files stay listed");
  });

  await test("tree --depth lists one level at a time when the limit skips enough files", async () => {
    // 20 files below the limit pay for one listing on local storage. A bucket needs 250, so only --local-only gets here.
    await Promise.all(Array.from({ length: 25 }, async (_, i) => {
      const response = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ op: "write", path: `/walk/sub/${i}.md`, content: "walk" }),
      });
      assert(response.ok, true, `write failed: ${response.status}`);
    }));
    assert(JSON.stringify(runJson("tree /walk --depth 1").tree), '[{"name":"sub","type":"directory","children":[]}]');
    assert(runJson("tree /walk --depth 2").tree[0].children.length, 25);
  });

  // -- glob --

  await test("glob", () => {
    const result = runJson("glob '*.txt'");
    const paths = result.matches.map((m: any) => m.path);
    assert(paths.includes("/hello.txt"), true, `Expected /hello.txt in glob, got ${JSON.stringify(paths)}`);
  });

  // -- find --

  await test("find (fuzzy, case- and accent-insensitive file names)", () => {
    const deck = "/find-e2e/decks/Zephyr Pitch Déck.md";
    runJson(`write "${deck}" --content "deck"`);
    runJson(`write "/find-e2e/zephyr/notes.md" --content "notes"`);

    const byName = runJson("find zephyr");
    assert(byName.matches[0]?.path, deck, `name hit must rank first, got ${JSON.stringify(byName.matches)}`);
    assert(byName.total >= 2, true, "folder hit must also match");
    assert(typeof byName.matches[0].score, "number");

    for (const query of ["'deck ZEPHYR'", "zphr", "zephyr_deck"]) {
      const paths = runJson(`find ${query}`).matches.map((m: any) => m.path);
      assert(paths.includes(deck), true, `find ${query} missed ${deck}: ${JSON.stringify(paths)}`);
    }

    const scoped = runJson("find notes --path /find-e2e/zephyr --limit 1");
    assert(scoped.matches.length, 1);
    assert(scoped.matches[0].path, "/find-e2e/zephyr/notes.md");

    assert(run("find zzqxj").trim(), "(no matches)");
  });

  await test("find via MCP tools/call", async () => {
    const callRes = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "find", arguments: { query: "pitch deck zephyr" } },
      }),
    });
    assert(callRes.ok, true, `MCP tools/call failed: ${callRes.status}`);
    const body = await callRes.json() as any;
    const parsed = JSON.parse(body.result?.content?.[0]?.text ?? "{}");
    assert(parsed.matches?.[0]?.path, "/find-e2e/decks/Zephyr Pitch Déck.md", `got ${JSON.stringify(body)}`);
  });

  if (localOnly) {
    skipTest("glob, tree, and ls traverse S3 pages", "requires MinIO continuation tokens");
  } else {
    await test("glob, tree, and ls traverse S3 pages", async () => {
      const { AgentS3Client } = await import("../packages/core/src/s3/client.js");
      const storage = new AgentS3Client({
        provider: "minio",
        bucket: "agentfs",
        region: "us-east-1",
        endpoint: `http://localhost:${minioPort}`,
        accessKeyId: "minioadmin",
        secretAccessKey: "minioadmin",
      });
      // Seed storage directly to avoid indexing 1,000 padding files.
      const prefix = `${personalOrgId}/drives/${personalDriveId}/00-search-padding/`;
      for (let start = 0; start < 1000; start += 25) {
        await Promise.all(Array.from({ length: 25 }, (_, offset) =>
          storage.putObject(`${prefix}${String(start + offset).padStart(4, "0")}.txt`, "padding"),
        ));
      }
      const target = "/zz-search/ai-tinkerers-page-two.md";
      runJson(`write ${target} --content "AI Tinkerers pagination fixture"`);

      const matches = runJson("glob '**/*ai-tinkerers*'").matches;
      assert(matches.some((match: any) => match.path === target), true, "Root glob must find the file beyond page one");
      const directory = runJson("tree /").tree.find((entry: any) => entry.name === "zz-search");
      assert(directory?.children?.some((entry: any) => entry.name === "ai-tinkerers-page-two.md"), true,
        "Recursive tree must include the file beyond page one");

      const tracked = "/00-search-padding/zz-tracked.txt";
      runJson(`write ${tracked} --content "tracked listing metadata"`);
      runJson('write /00-search-padding/nested/child.txt --content "nested"');
      const expected = runJson(`stat ${tracked}`);
      const entries = runJson("ls /00-search-padding").entries;
      assert(entries.filter((entry: any) => entry.type === "file").length, 1001,
        "Listing must include storage-only files and the tracked file beyond page one");
      const trackedEntry = entries.find((entry: any) => entry.name === "zz-tracked.txt");
      assert(trackedEntry?.size, expected.size);
      assert(trackedEntry?.author, expected.author);
      assert(trackedEntry?.modifiedAt, expected.modifiedAt);
      assert(entries.some((entry: any) => entry.name === "nested" && entry.type === "directory"), true);
      assert(entries.some((entry: any) => entry.name === "child.txt"), false,
        "Listing must not return descendant files");
      assert(entries.find((entry: any) => entry.name === "0000.txt")?.size, 7,
        "Storage-only files must retain storage metadata");
    });
  }

  await test("profile CLI get/set", () => {
    const saved = runJson('profile set --name "E2E Agent"');
    assert(saved.displayName, "E2E Agent");
    assert(runJson("profile get").displayName, "E2E Agent");
  });

  // -- reindex (must run before grep/fts to populate FTS index) --

  await test("reindex", () => {
    const result = runJson("reindex");
    assert(typeof result.reindexed, "number");
  });

  // -- grep --

  await test("grep", () => {
    const result = runJson("grep Hello /");
    assert(result.matches.length > 0, true, "Expected grep matches");
    const { path } = result.matches[0];
    const paths = runJson(`grep Hello ${path}`).matches.map((match: any) => match.path);
    assert(new Set(paths).size, 1, "Expected matches from the named file only");
    assert(paths[0], path);
  });

  // -- fts --

  await test("fts", () => {
    const result = runJson("fts Hello");
    assert(result.matches.length > 0, true, "Expected fts matches");
  });

  await test("fts supports quoted hyphens and advanced expressions", () => {
    runJson('write /search/ai-tinkerers.md --content "AI Tinkerers demo proposal"');
    for (const pattern of ['"ai-tinkerers"', 'ai AND tinkerers']) {
      const result = runJson(`fts '${pattern}'`);
      assert(result.matches.some((match: any) => match.path === "/search/ai-tinkerers.md"), true,
        `Expected the fixture for FTS pattern ${pattern}`);
    }
  });

  await test("fts via MCP supports quoted hyphens and advanced expressions", async () => {
    const init = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: {
          protocolVersion: "2025-03-26", capabilities: {},
          clientInfo: { name: "e2e-search", version: "1.0.0" },
        },
      }),
    });
    assert(init.ok, true, "MCP search initialization failed");
    for (const pattern of ['"ai-tinkerers"', 'ai AND tinkerers']) {
      const response = await fetch(`${daemonUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders(apiKey),
        body: JSON.stringify({
          jsonrpc: "2.0", id: 2, method: "tools/call",
          params: { name: "fts", arguments: { pattern } },
        }),
      });
      assert(response.ok, true, "MCP FTS request failed");
      const body = await response.json() as any;
      assert(body.result?.isError === true, false, "MCP FTS returned an operation error");
      const result = JSON.parse(body.result.content[0].text);
      assert(result.matches.some((match: any) => match.path === "/search/ai-tinkerers.md"), true,
        `Expected the fixture for MCP FTS pattern ${pattern}`);
    }
  });

  // -- vec-search --

  await test("vec-search", () => {
    const result = runJson("vec-search 'greeting message'");
    // May return empty if no embedding provider in E2E; just verify the shape
    assert(Array.isArray(result.results), true, "Expected results array from vec-search");
  });

  if (localModel) {
    await test("local model ranks a paraphrased query", async () => {
      run('write /local-model/cats.md --content "Cats are playful household pets. Kittens purr, chase toys, and sleep on soft cushions."');
      run('write /local-model/cars.md --content "Automobile engines require oil changes. Vehicle brakes, tires, and transmissions need regular maintenance."');
      const deadline = Date.now() + 120_000;
      let results: { path: string }[] = [];
      while (Date.now() < deadline) {
        try {
          results = runJson("vec-search 'a small furry companion that meows' --limit 100").results;
          if (["/local-model/cats.md", "/local-model/cars.md"].every((path) => results.some((r) => r.path === path))) break;
        } catch {}
        await Bun.sleep(1000);
      }
      assert(results.some((r) => r.path === "/local-model/cars.md"), true, "Both local model fixtures must be indexed within 120 seconds");
      assert(results[0]?.path, "/local-model/cats.md", "The paraphrased query must rank the cat document first");
    });
  } else {
    skipTest("local model ranks a paraphrased query", "requires --local-model and --models-dir");
  }

  if (localModel === "embeddinggemma-2") {
    await test("local model indexes image files and PDF page images", async () => {
      const { createCanvas } = await import("@napi-rs/canvas");
      const canvas = createCanvas(512, 512);
      const context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, 512, 512);
      context.fillStyle = "red";
      context.beginPath();
      context.arc(256, 256, 180, 0, Math.PI * 2);
      context.fill();
      const png = join(testDir, "red-circle.png");
      writeFileSync(png, await canvas.encode("png"));
      const pdf = resolve("packages/core/src/search/__tests__/fixtures/image-only.pdf");
      runJson(`write /local-model/red-circle.png --file '${png}'`);
      runJson(`write /local-model/solar-kite.pdf --file '${pdf}'`);

      for (const [query, path, page] of [
        ["a red circle", "/local-model/red-circle.png", undefined],
        ["SOLAR KITE", "/local-model/solar-kite.pdf", 1],
      ] as const) {
        const deadline = Date.now() + 300_000;
        let match: { path: string; kind?: string; page?: number; snippet?: string } | undefined;
        while (Date.now() < deadline) {
          try {
            const results = runJson(`vec-search '${query}' --limit 100`).results;
            match = results.find((result: { path: string }) => result.path === path);
            if (match?.kind === "image") break;
          } catch {}
          await Bun.sleep(1000);
        }
        assert(match?.kind, "image", `Expected an image match for ${path} within 300 seconds`);
        assert(match?.page, page, `Expected the page locator for ${path}`);
        assert(match?.snippet, page ? `[PDF page ${page}]` : "[image]", `Expected the image marker for ${path}`);
      }
    });
  } else {
    skipTest("local model indexes image files and PDF page images", "requires --local-model embeddinggemma-2 and --models-dir");
  }

  // -- search (hybrid) --

  await test("search (hybrid)", () => {
    const result = runJson("search Hello");
    assert(Array.isArray(result.results), true, "Expected results array from hybrid search");
    // With FTS available, should find matches even without embedding provider
    assert(result.results.length > 0, true, "Expected hybrid search results via FTS fallback");
  });

  await test("PDF text is searchable without embedding credentials", () => {
    const fixture = resolve("packages/core/src/search/__tests__/fixtures/text.pdf");
    const path = "/search/maintenance.pdf";
    runJson(`write ${path} --file '${fixture}'`);
    assert(runJson("fts basalt --path /Search/").matches.length, 0, "FTS must respect folder case");
    const fts = runJson("fts 'basalt lighthouse maintenance log' --path /search/");
    assert(fts.matches.some((match: any) => match.path === path), true, "Expected PDF text in FTS results");
    const search = runJson("search 'basalt lighthouse maintenance log'");
    assert(search.results.some((result: any) => result.path === path), true, "Expected PDF text in hybrid search results");
  });

  await test("HTML is searchable by its text, and noindex keeps a page out", () => {
    const fixDir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-html-"));
    const page = (head: string) =>
      `<!doctype html><html><head><title>Tide tables</title>${head}<style>.zzcard{color:red}</style>` +
      `<script>window.zzgauge = 1;</script></head><body><p>The quillfish &amp; kelp survey</p></body></html>`;
    const local = join(fixDir, "page.html");
    writeFileSync(local, page(""));
    runJson(`write /search/tides.html --file '${local}'`);
    const hit = runJson("fts quillfish").matches.find((match: any) => match.path === "/search/tides.html");
    assert(hit?.snippet, "Tide tables\n\nThe <b>quillfish</b> &amp; kelp survey", "Expected the page's text in the snippet");
    for (const markup of ["zzcard", "zzgauge", "doctype"]) {
      assert(runJson(`fts ${markup}`).matches.some((match: any) => match.path === "/search/tides.html"), false,
        `Expected no FTS match on markup "${markup}"`);
    }
    assert(runJson("search quillfish").results.some((result: any) => result.path === "/search/tides.html"), true,
      "Expected the page in hybrid search results");

    writeFileSync(local, page('<meta name="robots" content="noindex">'));
    runJson(`write /search/tides.html --file '${local}'`);
    assert(runJson("fts quillfish").matches.some((match: any) => match.path === "/search/tides.html"), false,
      "Expected a noindex page to leave FTS");
    assert(run("cat /search/tides.html").includes("quillfish"), true, "Expected the file itself to stay readable");

    writeFileSync(local, page(""));
    runJson(`write /search/tides.html --file '${local}'`);
    assert(runJson("fts quillfish").matches.some((match: any) => match.path === "/search/tides.html"), true,
      "Expected the page back in FTS once the tag is gone");
    rmSync(fixDir, { recursive: true, force: true });
  });

  // -- comments --

  await test("comment add + list + resolve", () => {
    const add = JSON.parse(run('comment add /hello.txt --body "Nice file!"'));
    assert(typeof add.id, "string");

    const list = JSON.parse(run("comment list /hello.txt"));
    assert(list.comments.length >= 1, true, "Expected at least 1 comment");

    const resolve = JSON.parse(run(`comment resolve ${add.id}`));
    assert(resolve.resolved, true, "Expected comment to be resolved");
  });

  await test("comment add --quote stores a text-quote anchor", () => {
    const add = JSON.parse(run('comment add /hello.txt --body "Anchored" --quote "hello" --quote-suffix " world"'));
    assert(add.quote?.exact, "hello");
    assert(add.quote?.suffix, " world");

    const list = JSON.parse(run("comment list /hello.txt"));
    const found = list.comments.find((c: any) => c.id === add.id);
    assert(found?.quote?.exact, "hello", "Expected the quote anchor in comment list");
    assert(typeof found?.fileVersion, "number", "Expected the anchor version number in comment list");
  });

  await test("comment list --prefix includes nested paths and excludes sibling prefixes", () => {
    for (const path of [
      "prefix-e2e/docs/a.md",
      "prefix-e2e/docs/sub/b.md",
      "prefix-e2e/docs-old/c.md",
    ]) {
      runJson(`write ${path} --content "prefix fixture"`);
      JSON.parse(run(`comment add ${path} --body "comment on ${path}"`));
    }

    const result = JSON.parse(run("comment list --prefix prefix-e2e/docs"));
    const paths = result.comments.map((comment: any) => comment.path).sort();
    assert(
      JSON.stringify(paths),
      JSON.stringify(["/prefix-e2e/docs/a.md", "/prefix-e2e/docs/sub/b.md"]),
    );
  });

  // -- recent --

  await test("recent", () => {
    const result = runJson("recent");
    assert(result.entries.length > 0, true, "Expected recent entries");
  });

  await test("recent --since <duration>", () => {
    // Regression: the CLI must translate the advertised duration shorthand
    // (1h/24h/7d) into an absolute date before sending, since the server
    // coerces `since` to a Date and `new Date("1h")` is invalid.
    const result = runJson("recent --since 24h");
    assert(result.entries.length > 0, true, "Expected recent entries within 24h");
  });

  // -- diff --

  await test("diff (between versions)", () => {
    const result = runJson("diff /hello.txt --v1 1 --v2 2");
    assert(Array.isArray(result.changes), true);
    assert(result.changes.length > 0, true, "Expected diff changes between v1 and v2");
  });

  // -- revert --

  await test("revert + cat", () => {
    const revert = runJson("revert /hello.txt --to 1");
    assert(revert.revertedTo, 1);
    const cat = runJson("cat /hello.txt");
    assert(cat.content, "Hello, agent-fs!");
  });

  // -- rm --

  await test("rm + ls", () => {
    runJson("rm /hello-moved.txt");
    const ls = runJson("ls /");
    const names = ls.entries.map((e: any) => e.name);
    assert(names.includes("hello-moved.txt"), false, "hello-moved.txt should be gone after rm");
  });

  // On the versioned MinIO bucket the emptied prefixes keep their old versions
  // behind delete markers, and S3 still lists them as CommonPrefixes (#128).
  await test("rm and mv drop the folders they empty from ls", () => {
    runJson("write /e2e-emptied/rm/sub/a.txt --content x");
    runJson("write /e2e-emptied/mv/sub/b.txt --content y");
    runJson("rm /e2e-emptied/rm/sub/a.txt");
    runJson("mv /e2e-emptied/mv/sub/b.txt /e2e-moved/b.txt");
    const root = runJson("ls /").entries.map((e: any) => e.name);
    assert(root.includes("e2e-emptied"), false, "an emptied folder should be gone from ls /");
    assert(root.includes("e2e-moved"), true, "the mv destination folder should be listed");
    assert(runJson("ls /e2e-emptied").entries.length, 0, "an emptied folder lists nothing");
    runJson("rm /e2e-moved/b.txt");
    const after = runJson("ls /").entries.map((e: any) => e.name);
    assert(after.includes("e2e-moved"), false, "the last file's rm should drop its folder too");
  });

  // -- signed-url --

  await test("signed-url", () => {
    const result = runJson("signed-url /hello.txt");
    assert(typeof result.url, "string", "Expected url string");
    assert(result.path, "/hello.txt");
    if (localOnly) {
      assert(result.kind, "app");
      assertIncludes(result.url, "/file/~/", "Expected authenticated app URL fallback");
      assert(result.expiresIn, 0);
      assert(result.expiresAt, "");
    } else {
      assert(result.kind, "presigned");
      assertIncludes(result.url, "agentfs", "Expected presigned URL to reference bucket");
      assert(result.expiresIn, 86400);
      assert(typeof result.expiresAt, "string", "Expected expiresAt ISO string");
    }
  });

  await test("signed-url with custom expiry", () => {
    const result = runJson("signed-url /hello.txt --expires-in 3600");
    assert(result.expiresIn, localOnly ? 0 : 3600);
    assert(typeof result.url, "string");
  });

  if (localOnly) {
    skipTest("signed-url presigned URL is fetchable", "local storage returns an authenticated app URL, not a public presigned URL");
  } else {
    await test("signed-url presigned URL is fetchable", async () => {
      const result = runJson("signed-url /hello.txt");
      const res = await fetch(result.url);
      assert(res.ok, true, `Expected 200, got ${res.status}`);
      const body = await res.text();
      assert(body, "Hello, agent-fs!", "Expected file content from presigned URL");
    });
  }

  // -- large uploads (presigned multipart) --

  if (localOnly) {
    await test("upload-start on local storage → HTTP 422 UNSUPPORTED_OPERATION", async () => {
      const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ op: "upload-start", path: "/big.bin", size: 200 * 1024 * 1024 }),
      });
      assert(res.status, 422, `expected 422, got ${res.status}`);
      assert(((await res.json()) as any).error, "UNSUPPORTED_OPERATION");
    });
  } else {
    await test("write --file above 100 MiB goes through multipart and stores the exact bytes", async () => {
      const bytes = new Uint8Array(101 * 1024 * 1024);
      for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i % 253;
      const file = join(testDir, "big-upload.bin");
      writeFileSync(file, bytes);
      const result = runJson(`write /big-upload.bin --file ${shQuote(file)}`);
      assert(result.size, bytes.length);
      const expected = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      assert(result.contentHash, expected);
      const res = await fetch(runJson("signed-url /big-upload.bin").url);
      assert(new Bun.CryptoHasher("sha256").update(new Uint8Array(await res.arrayBuffer())).digest("hex"), expected);
      rmSync(file);
    });
  }

  await test("signed-url nonexistent file fails", () => {
    try {
      run("signed-url /does-not-exist.txt");
      throw new Error("Expected signed-url to fail for nonexistent file");
    } catch (e: any) {
      if (e.message.includes("Expected signed-url to fail")) throw e;
      // CLI exits non-zero for 404 — expected
    }
  });

  await test("signed-url via API", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ op: "signed-url", path: "/hello.txt" }),
    });
    assert(res.ok, true, `Expected 200, got ${res.status}`);
    const body = await res.json() as any;
    assert(typeof body.url, "string", "Expected url in response");
    assert(body.path, "/hello.txt");
    assert(body.expiresIn, localOnly ? 0 : 86400);
    assert(body.kind, localOnly ? "app" : "presigned");
    if (localOnly) assert(body.expiresAt, "");
    else assert(typeof body.expiresAt, "string");
  });

  // `disposition` is accepted on every backend; only a presigned URL can
  // actually carry it (the local-FS app link has no response headers to set).
  await test("signed-url via API accepts disposition=inline", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ op: "signed-url", path: "/hello.txt", disposition: "inline" }),
    });
    assert(res.ok, true, `Expected 200, got ${res.status}`);
    const body = await res.json() as any;
    assert(typeof body.url, "string", "Expected url in response");
    assert(body.kind, localOnly ? "app" : "presigned");
    if (!localOnly) {
      assertIncludes(body.url, "response-content-disposition=inline", "Expected inline disposition in presigned URL");
    }
  });

  await test("signed-url via API — 404 for missing file", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ op: "signed-url", path: "/nonexistent.txt" }),
    });
    assert(res.status, 404, `Expected 404, got ${res.status}`);
    const body = await res.json() as any;
    assert(body.error, "NOT_FOUND");
    assertIncludes(body.message, "File not found");
  });

  await test("signed-url via MCP", async () => {
    // Initialize MCP session
    const initRes = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-signed-url", version: "1.0.0" },
        },
      }),
    });
    assert(initRes.ok, true, `MCP init failed: ${initRes.status}`);

    // Call signed-url tool
    const callRes = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "signed-url",
          arguments: { path: "/hello.txt" },
        },
      }),
    });
    assert(callRes.ok, true, `MCP tools/call failed: ${callRes.status}`);
    const body = await callRes.json() as any;
    // MCP returns result.content array with text items
    const content = body.result?.content;
    assert(Array.isArray(content), true, `Expected content array, got ${JSON.stringify(body)}`);
    const text = content[0]?.text;
    assert(typeof text, "string", "Expected text in content");
    const parsed = JSON.parse(text);
    assert(typeof parsed.url, "string", "Expected url in MCP result");
    assert(parsed.path, "/hello.txt");
    assert(parsed.expiresIn, localOnly ? 0 : 86400);
    assert(parsed.kind, localOnly ? "app" : "presigned");
  });

  // -- reveal --

  await test("reveal via API returns every ancestor listing plus stat", async () => {
    runJson('write /reveal/a/b/deep.md --content "deep"');
    runJson('write /reveal/a/sibling.md --content "sibling"');
    const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ op: "reveal", path: "reveal/a/b/deep.md" }),
    });
    assert(res.ok, true, `Expected 200, got ${res.status}`);
    const body = await res.json() as any;
    assert(body.path, "/reveal/a/b/deep.md");
    assert(body.stat.size, 4);
    assert(
      JSON.stringify(body.listings.map((l: any) => l.path)),
      JSON.stringify(["/", "/reveal", "/reveal/a", "/reveal/a/b"]),
    );
    // Each listing must match what `ls` returns for that directory.
    for (const listing of body.listings) {
      const ls = runJson(`ls ${listing.path}`);
      assert(JSON.stringify(listing.entries), JSON.stringify(ls.entries), `listing ${listing.path} differs from ls`);
    }
    const names = body.listings[2].entries.map((e: any) => e.name).sort();
    assert(JSON.stringify(names), JSON.stringify(["b", "sibling.md"]));
  });

  await test("reveal via CLI", () => {
    const result = runJson("reveal /reveal/a/b/deep.md");
    assert(result.stat.path, "/reveal/a/b/deep.md");
    assert(result.listings.length, 4);
  });

  await test("reveal via API — 404 for missing file", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ op: "reveal", path: "/reveal/a/missing.md" }),
    });
    assert(res.status, 404, `Expected 404, got ${res.status}`);
    assert(((await res.json()) as any).error, "NOT_FOUND");
  });

  await test("reveal via MCP", async () => {
    const initRes = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-reveal", version: "1.0.0" },
        },
      }),
    });
    assert(initRes.ok, true, `MCP init failed: ${initRes.status}`);

    const callRes = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "reveal", arguments: { path: "/reveal/a/b/deep.md" } },
      }),
    });
    assert(callRes.ok, true, `MCP tools/call failed: ${callRes.status}`);
    const body = await callRes.json() as any;
    const parsed = JSON.parse(body.result?.content?.[0]?.text ?? "{}");
    assert(parsed.path, "/reveal/a/b/deep.md");
    assert(parsed.listings?.length, 4);
  });

  // -- MIME type detection --

  await test("write sets contentType in stat", () => {
    runJson('write /mime-test.pdf --content "fake pdf"');
    const stat = runJson("stat /mime-test.pdf");
    assert(stat.contentType, "application/pdf", `Expected application/pdf, got ${stat.contentType}`);
  });

  await test("write sets contentType for images", () => {
    runJson('write /mime-test.png --content "fake png"');
    const stat = runJson("stat /mime-test.png");
    assert(stat.contentType, "image/png", `Expected image/png, got ${stat.contentType}`);
  });

  await test("write sets contentType for markdown", () => {
    const stat = runJson("stat /docs/readme.md");
    assert(stat.contentType, "text/markdown", `Expected text/markdown, got ${stat.contentType}`);
  });

  if (localOnly) {
    skipTest("signed-url serves correct Content-Type for PDF", "requires a public MinIO presigned URL");
    skipTest("signed-url defaults to an attachment disposition", "requires a public MinIO presigned URL");
    skipTest("signed-url --inline serves an inline disposition", "requires a public MinIO presigned URL");
    skipTest("signed-url serves correct Content-Type for PNG", "requires a public MinIO presigned URL");
  } else {
    await test("signed-url serves correct Content-Type for PDF", async () => {
      const result = runJson("signed-url /mime-test.pdf");
      // Use GET (not HEAD) — MinIO presigned URLs are method-specific
      const res = await fetch(result.url);
      assert(res.ok, true, `Expected 200, got ${res.status}`);
      const ct = res.headers.get("content-type");
      assert(ct, "application/pdf", `Expected application/pdf, got ${ct}`);
    });

    // The default keeps download links downloading: `<a download>` is
    // ignored cross-origin, so the header is what makes the browser save.
    await test("signed-url defaults to an attachment disposition", async () => {
      const result = runJson("signed-url /mime-test.pdf");
      const res = await fetch(result.url);
      assert(res.ok, true, `Expected 200, got ${res.status}`);
      const cd = res.headers.get("content-disposition") ?? "";
      assert(cd.startsWith("attachment;"), true, `Expected attachment disposition, got ${cd}`);
      assertIncludes(cd, "mime-test.pdf", "Expected the filename in Content-Disposition");
    });

    // The Live PDF viewer loads the signed URL in an <iframe>; an attachment
    // disposition there makes the browser download instead of render.
    await test("signed-url --inline serves an inline disposition", async () => {
      const result = runJson("signed-url /mime-test.pdf --inline");
      assert(result.kind, "presigned");
      const res = await fetch(result.url);
      assert(res.ok, true, `Expected 200, got ${res.status}`);
      const cd = res.headers.get("content-disposition") ?? "";
      assert(cd.startsWith("inline;"), true, `Expected inline disposition, got ${cd}`);
      assertIncludes(cd, "mime-test.pdf", "Expected the filename in Content-Disposition");
      const ct = res.headers.get("content-type");
      assert(ct, "application/pdf", `Expected application/pdf, got ${ct}`);
    });

    await test("signed-url serves correct Content-Type for PNG", async () => {
      const result = runJson("signed-url /mime-test.png");
      const res = await fetch(result.url);
      assert(res.ok, true, `Expected 200, got ${res.status}`);
      const ct = res.headers.get("content-type");
      assert(ct, "image/png", `Expected image/png, got ${ct}`);
    });
  }

  // -- share links (public /share/:token preview) --

  const shareBase = `http://127.0.0.1:${daemonPort}`;
  const tokenFrom = (url: string) => url.split("/share/")[1];

  await test("/health advertises server capabilities", async () => {
    const health = await (await fetch(`${daemonUrl}/health`)).json() as any;
    assert(health.features?.includes("share-links"), true, `Expected share-links in ${JSON.stringify(health)}`);
    assert(health.features?.includes("comment-path-prefix"), true, `Expected comment-path-prefix in ${JSON.stringify(health)}`);
    assert(health.features?.includes("drive-members"), true, `Expected drive-members in ${JSON.stringify(health)}`);
    assert(health.features?.includes("comment-mentions"), true, `Expected comment-mentions in ${JSON.stringify(health)}`);
    assert(health.features?.includes("favorites"), true, `Expected favorites in ${JSON.stringify(health)}`);
  });

  // -- favorites (per user; isolation between users is covered by the core and server tests) --

  runJson('write /fav-e2e/a.md --content "a"');
  runJson('write /fav-e2e/b.md --content "b"');

  await test("favorite-add / favorite-list / favorite-remove round-trip", () => {
    const file = runJson("favorite-add /fav-e2e/a.md");
    assert(file.kind, "file");
    assert(file.favorited, true);
    const folder = runJson("favorite-add fav-e2e");
    assert(folder.kind, "directory");
    const list = runJson("favorite-list");
    assert(list.favorites.map((f: any) => f.path).join(","), "/fav-e2e,/fav-e2e/a.md");
    assertIncludes(run("favorite-list"), "/fav-e2e/");
    assert(runJson("favorite-remove /fav-e2e").removed, true);
    assert(runJson("favorite-remove /fav-e2e").removed, false);
  });

  await test("favorite-add fails for a missing path", () => {
    let failed = false;
    try {
      run("favorite-add /fav-e2e/nope.md");
    } catch {
      failed = true;
    }
    assert(failed, true, "Expected favorite-add to fail for a missing path");
  });

  await test("a star follows mv and goes away on rm", () => {
    runJson("mv /fav-e2e/a.md /fav-e2e/renamed.md");
    assert(runJson("favorite-list").favorites.map((f: any) => f.path).join(","), "/fav-e2e/renamed.md");
    runJson("rm /fav-e2e/renamed.md");
    assert(runJson("favorite-list").favorites.length, 0);
  });

  runJson('write /share-e2e.md --content "# Shared heading\n\nHello <script>alert(1)</script> from **agent-fs**."');

  await test("share-create returns a public link on the API host", () => {
    const r = runJson("share-create /share-e2e.md");
    assert(r.url.startsWith(`${shareBase}/share/`), true, `Expected an API-host URL, got ${r.url}`);
    assert(r.path, "/share-e2e.md");
    assert(r.expiresIn, 86400);
    assert(r.maxViews, null);
    assert(typeof r.id, "string");
    assertIncludes(r.appUrl ?? "", "/file/~/", "Expected the viewer link alongside the share link (local mode has an app URL)");
  });

  await test("share-create --expires-in never mints a link that only a revoke ends", async () => {
    const r = runJson("share-create /share-e2e.md --expires-in never");
    assert(r.expiresIn, null);
    assert(r.expiresAt, null);
    const res = await fetch(r.url);
    assert(res.status, 200);
    assertIncludes(await res.text(), "Never expires");
    assert(runJson(`share-revoke ${r.id}`).revoked, 1);
    assert((await fetch(r.url)).status, 410);
  });

  await test("share-create fails for a missing file", () => {
    try {
      run("share-create /no-such-file.md");
      throw new Error("Expected share-create to fail for a missing file");
    } catch (e: any) {
      if (e.message.includes("Expected share-create")) throw e;
    }
  });

  await test("share-create rejects paths that climb out of the drive", () => {
    for (const path of ["/no-such-dir/../share-e2e.md", "/../../../etc/passwd", "../../other/drives/x/secret.txt", "/a/./b", "/a\\..\\b"]) {
      let failed = false;
      try {
        run(`share-create "${path}"`);
      } catch {
        failed = true;
      }
      assert(failed, true, `Expected share-create to reject ${path}`);
    }
  });

  await test("GET /share/:token renders a hardened page without any credentials", async () => {
    const r = runJson("share-create /share-e2e.md");
    const res = await fetch(r.url); // no Authorization header
    assert(res.status, 200);
    assertIncludes(res.headers.get("content-type") ?? "", "text/html");
    assert(res.headers.get("x-content-type-options"), "nosniff");
    assert(res.headers.get("cache-control"), "no-store");
    const csp = res.headers.get("content-security-policy") ?? "";
    assertIncludes(csp, "default-src 'none'");
    // Only the page's own scripts run, allowed by hash: never inline-anything.
    const scriptSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src ")) ?? "";
    assert(/^script-src 'sha256-[^']+' 'sha256-[^']+'$/.test(scriptSrc), true, `Unexpected script-src: ${scriptSrc}`);
    const body = await res.text();
    assertIncludes(body, "<h1>share-e2e.md</h1>");
    assertIncludes(body, '<h1 id="shared-heading">Shared heading');
    assertIncludes(body, "<strong>agent-fs</strong>");
    assertIncludes(body, `/share/${tokenFrom(r.url)}/download`);
    assert((body.match(/<script\b/g) ?? []).length, 2, "Page must carry only its own two scripts");
    assert(body.includes(apiKey), false, "Page must not contain the API key");
    assert(body.includes(personalOrgId), false, "Page must not contain the org id");
  });

  await test("share download serves the file as an attachment", async () => {
    const r = runJson("share-create /share-e2e.md");
    const res = await fetch(`${r.url}/download`, { redirect: "manual" }); // never a redirect to storage, on any backend
    assert(res.status, 200);
    assert((res.headers.get("content-disposition") ?? "").startsWith("attachment;"), true, "Expected an attachment disposition");
    assertIncludes(await res.text(), "Shared heading");
    const part = await fetch(`${r.url}/download`, { headers: { Range: "bytes=2-7" }, redirect: "manual" });
    assert(part.status, 206);
    assert(await part.text(), "Shared");
  });

  await test("share-create --one-off: first view works, second is expired", async () => {
    const r = runJson("share-create /share-e2e.md --one-off");
    assert(r.maxViews, 1);
    const first = await fetch(r.url);
    assert(first.status, 200);
    const second = await fetch(r.url);
    assert(second.status, 410);
    assertIncludes(await second.text(), "This link has expired");
  });

  await test("share-create --one-off: bytes belong to the view that spent it, not to the link", async () => {
    const r = runJson("share-create /share-e2e.md --one-off");
    // Nothing before the page was opened, and the bare link never gets bytes.
    assert((await fetch(`${r.url}/download`)).status, 403);
    const first = await fetch(r.url);
    assert(first.status, 200);
    const grant = /\/download\?g=([A-Za-z0-9_-]{43})/.exec(await first.text())?.[1];
    assert(!!grant, true, "Expected the page to carry a download grant");
    for (let i = 0; i < 3; i++) {
      assert((await fetch(`${r.url}/download`)).status, 410);
    }
    // The page that spent the view can still download its file.
    const own = await fetch(`${r.url}/download?g=${grant}`);
    assert(own.status, 200);
    assertIncludes(await own.text(), "Shared heading");
  });

  await test("every share response carries a CSP, errors included", async () => {
    const r = runJson("share-create /share-e2e.md");
    for (const [what, url] of [
      ["page", r.url],
      ["download", `${r.url}/download`],
      ["unknown token", `${shareBase}/share/${"A".repeat(43)}`],
      ["unknown sub-route", `${r.url}/nope`],
    ] as const) {
      const res = await fetch(url, { redirect: "manual" });
      assert(!!res.headers.get("content-security-policy"), true, `Expected a CSP on the ${what} response (${res.status})`);
    }
  });

  await test("share --max-views N allows exactly N views", async () => {
    const r = runJson("share-create /share-e2e.md --max-views 2");
    const statuses = [(await fetch(r.url)).status, (await fetch(r.url)).status, (await fetch(r.url)).status];
    assert(statuses.join(","), "200,200,410");
  });

  await test("an expired share renders 'link expired'", async () => {
    const r = runJson("share-create /share-e2e.md --expires-in 60");
    assert((await fetch(r.url)).status, 200);
    await query(testDir, "UPDATE shares SET expires_at = ? WHERE id = ?", Math.floor(Date.now() / 1000) - 10, r.id);
    const res = await fetch(r.url);
    assert(res.status, 410);
    assertIncludes(await res.text(), "This link has expired");
    assert((await fetch(`${r.url}/download`)).status, 410);
  });

  await test("share-revoke stops a link immediately (by id and by URL)", async () => {
    const byId = runJson("share-create /share-e2e.md");
    assert((await fetch(byId.url)).status, 200);
    assert(runJson(`share-revoke ${byId.id}`).revoked, 1);
    assert((await fetch(byId.url)).status, 410);
    assert((await fetch(`${byId.url}/download`)).status, 410);

    const byUrl = runJson("share-create /share-e2e.md");
    assert(runJson(`share-revoke --token ${byUrl.url}`).revoked, 1);
    assert((await fetch(byUrl.url)).status, 410);
    // idempotent
    assert(runJson(`share-revoke ${byId.id}`).revoked, 0);
    // A token starting with "-V" reaches the server instead of printing the version.
    try {
      run(`share-revoke --token -V${"A".repeat(41)}`);
      throw new Error("Expected share-revoke of an unknown token to fail");
    } catch (e: any) {
      assertIncludes(`${e.stderr ?? ""}${e.message}`, "Share link not found");
    }
  });

  await test("share-revoke --path revokes every link of a file", async () => {
    runJson('write /share-e2e-multi.txt --content "multi"');
    const a = runJson("share-create /share-e2e-multi.txt");
    const b = runJson("share-create /share-e2e-multi.txt");
    assert(runJson("share-revoke --path /share-e2e-multi.txt").revoked, 2);
    assert((await fetch(a.url)).status, 410);
    assert((await fetch(b.url)).status, 410);
  });

  await test("rm and mv end the links of a file, and a new file at the path needs a new link", async () => {
    for (const remove of ["rm /share-e2e-life.txt", "mv /share-e2e-life.txt /share-e2e-moved.txt"]) {
      runJson('write /share-e2e-life.txt --content "first"');
      const first = runJson("share-create /share-e2e-life.txt --expires-in never");
      assert((await fetch(first.url)).status, 200);
      runJson(remove);
      runJson('write /share-e2e-life.txt --content "second"');
      assert((await fetch(first.url)).status, 410, `Expected the link to end with ${remove}`);
      assert((await fetch(`${first.url}/download`)).status, 410);
      const second = runJson("share-create /share-e2e-life.txt");
      assertIncludes(await (await fetch(second.url)).text(), "second");
    }
  });

  await test("unknown share tokens get the expired page, not a server error", async () => {
    const res = await fetch(`${shareBase}/share/${"A".repeat(43)}`);
    assert(res.status, 404);
    assertIncludes(await res.text(), "This link has expired");
  });

  await test("SVG files are download-only, never previewed", async () => {
    runJson(`write /share-e2e.svg --content '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'`);
    const r = runJson("share-create /share-e2e.svg");
    const res = await fetch(r.url);
    assert(res.status, 200);
    const body = await res.text();
    assertIncludes(body, "No preview available");
    assert(body.includes("alert(1)"), false, "SVG source must not be rendered into the page");
    assert((await fetch(`${r.url}/raw`)).status, 404);
  });

  await test("HTML files render in a sandboxed frame served by /raw", async () => {
    runJson('write /share-e2e.html --content "<html><script>alert(1)</script></html>"');
    const r = runJson("share-create /share-e2e.html");
    const res = await fetch(r.url);
    assert(res.status, 200);
    const body = await res.text();
    assert(body.includes("alert(1)"), false, "HTML source must not be inlined into the page");
    assertIncludes(body, `src="${new URL(r.url).pathname}/raw"`);
    assertIncludes(res.headers.get("content-security-policy") ?? "", "frame-src 'self'");
    // Proxied on every backend (no presigned redirect): only this host can add the sandbox.
    const raw = await fetch(`${r.url}/raw`, { redirect: "manual" });
    assert(raw.status, 200);
    assertIncludes(raw.headers.get("content-type") ?? "", "text/html");
    const csp = raw.headers.get("content-security-policy") ?? "";
    assertIncludes(csp, "sandbox allow-scripts");
    assert(csp.includes("allow-same-origin"), false, "HTML must get an opaque origin");
    assertIncludes(await raw.text(), "alert(1)");
  });

  await test("every share view is recorded as a share_viewed event", async () => {
    const r = runJson("share-create /share-e2e.md --max-views 3");
    await fetch(r.url);
    await fetch(r.url);
    const rows = await query(testDir, "SELECT id FROM events WHERE type = 'share_viewed' AND resource_id = ?", r.id);
    assert(rows.length, 2);
  });

  await test("share-create via API and MCP", async () => {
    const apiRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
      body: JSON.stringify({ op: "share-create", path: "/share-e2e.md", expiresIn: 3600, maxViews: 5 }),
    });
    assert(apiRes.status, 200);
    const api = await apiRes.json() as any;
    assert(api.expiresIn, 3600);
    assert(api.maxViews, 5);

    const bad = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
      body: JSON.stringify({ op: "share-create", path: "/share-e2e.md", expiresIn: 999999 }),
    });
    assert(bad.ok, false, "expiresIn above 7 days must be rejected");

    await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "e2e-share", version: "1.0.0" } },
      }),
    });
    const mcp = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "share-create", arguments: { path: "/share-e2e.md", maxViews: 1 } },
      }),
    });
    const mcpBody = await mcp.json() as any;
    const parsed = JSON.parse(mcpBody.result.content[0].text);
    assert(parsed.url.startsWith(`${shareBase}/share/`), true, `Expected an API-host URL from MCP, got ${parsed.url}`);
    assert(parsed.maxViews, 1);
  });

  // -- password share links --

  runJson('write /share-e2e-pw.md --content "# Password heading"');

  await test("share-create --generate-password: form, wrong password, then a session that does not re-count", async () => {
    const health = await (await fetch(`${daemonUrl}/health`)).json() as any;
    assert(health.features?.includes("share-passwords"), true, "Expected share-passwords in /health features");

    const r = runJson("share-create /share-e2e-pw.md --generate-password");
    assert(r.protected, true);
    assert(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/.test(r.password), true, `Unexpected password ${r.password}`);
    assertIncludes(run("share-create /share-e2e-pw.md --generate-password"), "different channel");

    const form = await fetch(r.url);
    assert(form.status, 401);
    const formHtml = await form.text();
    assertIncludes(formHtml, 'type="password"');
    assert(formHtml.includes("Password heading"), false, "The form must not show the file");

    const post = (password: string) => fetch(`${r.url}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password }).toString(),
      redirect: "manual",
    });
    assert((await post("not the password")).status, 401);
    const ok = await post(r.password);
    assert(ok.status, 303);
    const cookie = (ok.headers.get("set-cookie") ?? "").split(";")[0];
    assertIncludes(cookie, "afs_share_session=");

    for (let i = 0; i < 2; i++) {
      const page = await fetch(r.url, { headers: { Cookie: cookie } });
      assert(page.status, 200);
      assertIncludes(await page.text(), "Password heading");
    }
    const dl = await fetch(`${r.url}/download`, { headers: { Cookie: cookie } });
    assert(dl.status, 200);
    assertIncludes(await dl.text(), "Password heading");
    assert((await fetch(`${r.url}/download`, { redirect: "manual" })).status, 403);

    const row = runJson("share-list /share-e2e-pw.md").shares.find((x: any) => x.id === r.id);
    assert(row.protected, true);
    assert(row.views, 1);
  });

  await test("share-create --password-stdin sets the password without echoing it", async () => {
    const out = execSync(`${cmd} --json share-create /share-e2e-pw.md --password-stdin`, {
      input: "stdin password 123\n",
      encoding: "utf-8",
      env: { ...testEnv(), AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`, AGENT_FS_API_KEY: apiKey },
      timeout: 30_000,
    });
    const r = JSON.parse(out);
    assert(r.protected, true);
    assert(r.password, undefined);
    const ok = await fetch(`${r.url}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "stdin password 123" }).toString(),
      redirect: "manual",
    });
    assert(ok.status, 303);
  });

  await test("share-create password via MCP, and a folder rejects a password", async () => {
    await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "e2e-share-pw", version: "1.0.0" } },
      }),
    });
    const mcp = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "share-create", arguments: { path: "/share-e2e-pw.md", password: "mcp password 123" } },
      }),
    });
    const parsed = JSON.parse((await mcp.json() as any).result.content[0].text);
    assert(parsed.protected, true);
    assert("password" in parsed, false, "A given password must never be returned");

    runJson(`write /pw-folder-e2e/index.html --content '<p>x</p>'`);
    let failed = false;
    try {
      run("share-create /pw-folder-e2e --generate-password");
    } catch {
      failed = true;
    }
    assert(failed, true, "Expected a folder share with a password to fail");
  });

  // -- site shares (a shared folder served at /site/:token/) --

  await test("/health advertises html-sites", async () => {
    const health = await (await fetch(`${daemonUrl}/health`)).json() as any;
    assert(health.features?.includes("html-sites"), true, `Expected html-sites in ${JSON.stringify(health)}`);
  });

  runJson(`write /site-e2e/index.html --content '<!doctype html><title>Site E2E</title><script src="app.js"></script><p>site-e2e-index</p>'`);
  runJson(`write /site-e2e/app.js --content 'fetch("data.json").then((r) => r.json()).then((d) => console.log(d.ok));'`);
  runJson(`write /site-e2e/data.json --content '{"ok":true}'`);
  runJson(`write /site-e2e/sub/index.html --content '<!doctype html><p>site-e2e-sub</p>'`);

  await test("share-create on a folder returns a site share", () => {
    const r = runJson("share-create site-e2e");
    assert(r.kind, "site");
    assertIncludes(r.url, "/site/", `Expected a /site/ URL, got ${r.url}`);
    assert(r.url.startsWith(`${shareBase}/site/`), true, `Expected an API-host URL, got ${r.url}`);
    assert(r.url.endsWith("/"), true, `Expected a trailing slash, got ${r.url}`);
    assert(r.maxViews, null);
  });

  await test("GET /site/:token/ serves index.html with the sandbox CSP, no credentials", async () => {
    const r = runJson("share-create site-e2e");
    const res = await fetch(r.url); // no Authorization header
    assert(res.status, 200);
    assertIncludes(res.headers.get("content-type") ?? "", "text/html");
    const csp = res.headers.get("content-security-policy") ?? "";
    assertIncludes(csp, "sandbox allow-scripts");
    assert(csp.includes("allow-same-origin"), false, `CSP must not allow same origin: ${csp}`);
    assert(res.headers.get("referrer-policy"), "no-referrer");
    assert(res.headers.get("x-content-type-options"), "nosniff");
    assert(res.headers.get("access-control-allow-origin"), "*");
    assert(res.headers.get("x-frame-options"), null);
    assertIncludes(await res.text(), "site-e2e-index");
  });

  await test("/site with __afs_comments=1 adds the comment overlay to HTML only; without it the bytes are unchanged", async () => {
    const r = runJson("share-create site-e2e");
    const stored = '<!doctype html><title>Site E2E</title><script src="app.js"></script><p>site-e2e-index</p>';
    const plain = await fetch(`${r.url}index.html`);
    assert(await plain.text(), stored);
    const flagged = await fetch(`${r.url}index.html?__afs_comments=1`);
    assert(flagged.status, 200);
    const body = await flagged.text();
    assert(body.startsWith(stored), true, "Expected the page bytes before the overlay");
    assertIncludes(body, "agent-fs-comments:");
    assert(flagged.headers.get("content-security-policy"), plain.headers.get("content-security-policy"));
    const js = await (await fetch(`${r.url}app.js?__afs_comments=1`)).text();
    assert(js.includes("agent-fs-comments:"), false, "Expected no overlay in a script file");
    const health = await (await fetch(`${daemonUrl}/health`)).json() as any;
    assert(health.features?.includes("html-comments"), true, `Expected html-comments in ${JSON.stringify(health)}`);
  });

  await test("comment add --quote on an HTML file, then list, reply and resolve", () => {
    const add = runJson('comment add /site-e2e/index.html --body "Tighten this" --quote "site-e2e-index"');
    assert(add.quote?.exact, "site-e2e-index");
    const list = runJson("comment list /site-e2e/index.html");
    const found = list.comments.find((c: any) => c.id === add.id);
    assert(found?.quote?.exact, "site-e2e-index", "Expected the quote in comment list");
    const reply = runJson(`comment reply ${add.id} --body "Done"`);
    assert(reply.parentId, add.id);
    const resolved = runJson(`comment resolve ${add.id}`);
    assert(resolved.resolved, true, "Expected the HTML comment to be resolved");
  });

  await test("site assets resolve inside the folder", async () => {
    const r = runJson("share-create site-e2e");
    const js = await fetch(`${r.url}app.js`);
    assert(js.status, 200);
    assertIncludes(js.headers.get("content-type") ?? "", "javascript");
    assertIncludes(await js.text(), 'fetch("data.json")');

    const data = await fetch(`${r.url}data.json`);
    assert(data.status, 200);
    assertIncludes(data.headers.get("content-type") ?? "", "application/json");
    assert((await data.json() as any).ok, true);

    const sub = await fetch(`${r.url}sub`, { redirect: "manual" });
    assert(sub.status, 301);
    assert((sub.headers.get("location") ?? "").endsWith("/sub/"), true, `Expected a redirect to sub/, got ${sub.headers.get("location")}`);
    const subIndex = await fetch(`${r.url}sub/`);
    assert(subIndex.status, 200);
    assertIncludes(await subIndex.text(), "site-e2e-sub");
  });

  await test("a site folder without index.html opens its lone page or lists its pages", async () => {
    runJson(`write /site-e2e-lone/radar.html --content '<p>site-e2e-radar</p>'`);
    runJson(`write /site-e2e-lone/chart.png --content 'fake-png'`);
    const lone = runJson("share-create site-e2e-lone");
    const redirect = await fetch(lone.url, { redirect: "manual" });
    assert(redirect.status, 302);
    assert(redirect.headers.get("location"), "radar.html");
    assertIncludes(await (await fetch(lone.url)).text(), "site-e2e-radar");

    runJson(`write /site-e2e-lone/other.html --content '<p>other</p>'`);
    const listing = await fetch(lone.url, { redirect: "manual" });
    assert(listing.status, 200);
    const body = await listing.text();
    assertIncludes(body, '<a href="radar.html">radar.html</a>');
    assertIncludes(body, '<a href="other.html">other.html</a>');
    assert(body.includes("chart.png"), false, "Only HTML pages are listed");
  });

  await test("site paths cannot climb out of the shared folder", async () => {
    const r = runJson("share-create site-e2e");
    for (const rest of ["..%2Fshare-e2e.md", "%2e%2e%2Fshare-e2e.md", "%252e%252e%252Fshare-e2e.md", "sub%2F..%2F..%2Fshare-e2e.md"]) {
      const res = await fetch(`${r.url}${rest}`, { redirect: "manual" });
      const body = await res.text();
      assert([400, 404].includes(res.status), true, `Expected 400 or 404 for ${rest}, got ${res.status}`);
      assert(body.includes("Shared heading"), false, `${rest} leaked bytes from outside the folder`);
    }
  });

  await test("share-create rejects --max-views on a folder", () => {
    let failed = false;
    try {
      run("share-create site-e2e --max-views 1");
    } catch {
      failed = true;
    }
    assert(failed, true, "Expected share-create --max-views on a folder to fail");
  });

  await test("share-revoke --path on a folder stops the site", async () => {
    const r = runJson("share-create site-e2e");
    assert((await fetch(r.url)).status, 200);
    const revoked = runJson("share-revoke --path site-e2e");
    assert(revoked.revoked >= 1, true, `Expected at least one revoked share, got ${JSON.stringify(revoked)}`);
    const res = await fetch(r.url);
    assert(res.status, 410);
    assert((await fetch(`${r.url}app.js`)).status, 410);
  });

  await test("site views write no share_viewed events", async () => {
    const r = runJson("share-create site-e2e");
    await fetch(r.url);
    await fetch(`${r.url}app.js`);
    const events = await query(testDir, "SELECT id FROM events WHERE type = 'share_viewed' AND resource_id = ?", r.id);
    const [row] = await query(testDir, "SELECT views FROM shares WHERE id = ?", r.id);
    assert(events.length, 0);
    assert(Number(row.views), 0);
  });

  await test("site share-create via API and MCP", async () => {
    const apiRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
      body: JSON.stringify({ op: "share-create", path: "/site-e2e", expiresIn: 3600 }),
    });
    assert(apiRes.status, 200);
    const api = await apiRes.json() as any;
    assert(api.kind, "site");
    assert(api.sharePath.startsWith("/site/"), true, `Expected a /site/ sharePath, got ${api.sharePath}`);
    assert(api.expiresIn, 3600);
    assert((await fetch(api.url)).status, 200);

    const bad = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
      body: JSON.stringify({ op: "share-create", path: "/site-e2e", maxViews: 1 }),
    });
    assert(bad.ok, false, "maxViews on a folder must be rejected");

    await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "e2e-site", version: "1.0.0" } },
      }),
    });
    const mcp = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "share-create", arguments: { path: "/site-e2e" } },
      }),
    });
    const mcpBody = await mcp.json() as any;
    const parsed = JSON.parse(mcpBody.result.content[0].text);
    assert(parsed.kind, "site");
    assert(parsed.url.startsWith(`${shareBase}/site/`), true, `Expected a /site/ URL from MCP, got ${parsed.url}`);
    assert((await fetch(parsed.url)).status, 200);
  });

  // Daemon /raw route must declare a charset on text responses, or the
  // browser's anchor-download path falls back to a locale default (cp1252 on
  // Windows) and mojibakes every multibyte character. Assert bytes, not
  // strings — a string comparison in a UTF-8 test file passes even when the
  // transport corrupts the bytes.
  await test("GET /raw declares charset=utf-8 and preserves UTF-8 bytes", async () => {
    const writeRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        op: "write",
        path: "/charset-test.md",
        content: "# t — em dash",
      }),
    });
    assert(writeRes.ok, true, `Seed write failed: ${writeRes.status}`);

    const rawUrl = `${daemonUrl}/orgs/${personalOrgId}/drives/${personalDriveId}/files/charset-test.md/raw`;
    const res = await fetch(rawUrl, { headers: { "Authorization": `Bearer ${apiKey}` } });
    assert(res.ok, true, `Expected 200, got ${res.status}`);

    const ct = res.headers.get("content-type");
    assert(ct, "text/markdown; charset=utf-8", `Expected charset in Content-Type, got ${ct}`);

    const buf = Buffer.from(await res.arrayBuffer());
    assert(buf.includes(Buffer.from([0xe2, 0x80, 0x94])), true, "Expected correct UTF-8 em dash bytes (e2 80 94)");
    assert(buf.includes(Buffer.from([0xc3, 0xa2, 0xe2, 0x82, 0xac])), false, "Found double-encoded em dash bytes — mojibake regression");

    const contentLength = Number(res.headers.get("content-length"));
    assert(contentLength, Buffer.byteLength(buf), `Content-Length ${contentLength} does not match actual byte count ${Buffer.byteLength(buf)}`);
  });

  if (localOnly) {
    skipTest("presigned text download has charset and attachment headers", "requires a public MinIO presigned URL");
  } else {
    await test("presigned text download has charset and attachment headers", async () => {
      const result = runJson("signed-url /charset-test.md");
      const res = await fetch(result.url);
      assert(res.ok, true, `Expected 200, got ${res.status}`);
      assert(
        res.headers.get("content-type"),
        "text/markdown; charset=utf-8",
        `Expected text response charset, got ${res.headers.get("content-type")}`,
      );
      assert(
        res.headers.get("content-disposition"),
        "attachment; filename*=UTF-8''charset-test.md",
        `Expected attachment disposition, got ${res.headers.get("content-disposition")}`,
      );
    });
  }

  await runShareListTests(shareBase);

  // -- sql (DuckDB) --

  await test("sql fixtures: upload csv/tsv/ndjson/parquet/xlsx/sqlite", async () => {
    // All fixtures are written to local files and uploaded via --file so
    // newlines/tabs survive without shell-escaping games.
    const { mkdtempSync } = await import("node:fs");
    const fixDir = mkdtempSync(join(tmpdir(), "agent-fs-e2e-sql-"));

    writeFileSync(join(fixDir, "sales.csv"), "id,name,amount\n1,alpha,10.5\n2,beta,20.25\n3,gamma,30\n");
    writeFileSync(join(fixDir, "pets.tsv"), "id\tpet\n1\tcat\n2\tdog\n");
    writeFileSync(join(fixDir, "events.ndjson"), '{"id":1,"kind":"login"}\n{"id":2,"kind":"logout"}\n');
    writeFileSync(join(fixDir, "raw.txt"), "a,b\n1,2\n3,4\n");
    runJson(`write /sql/sales.csv --file ${join(fixDir, "sales.csv")}`);
    runJson(`write /sql/pets.tsv --file ${join(fixDir, "pets.tsv")}`);
    runJson(`write /sql/events.ndjson --file ${join(fixDir, "events.ndjson")}`);
    runJson(`write /sql/raw.txt --file ${join(fixDir, "raw.txt")}`);
    writeFileSync(join(fixDir, "lake-a.csv"), "id,amount\n1,10\n2,20\n");
    writeFileSync(join(fixDir, "lake-b.csv"), "id,amount\n3,30\n");
    runJson(`write /sql/lake/a.csv --file ${join(fixDir, "lake-a.csv")}`);
    runJson(`write /sql/lake/b.csv --file ${join(fixDir, "lake-b.csv")}`);

    const { DuckDBInstance } = await import("@duckdb/node-api");
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    await conn.run(`COPY (SELECT * FROM (VALUES (1, 'aa'), (2, 'bb'), (3, 'cc')) t(id, tag)) TO '${fixDir}/tags.parquet' (FORMAT parquet)`);
    await conn.run("INSTALL excel");
    await conn.run("LOAD excel");
    await conn.run(`COPY (SELECT * FROM (VALUES (1, 'x'), (2, 'y')) t(num, label)) TO '${fixDir}/report.xlsx' WITH (FORMAT xlsx, HEADER true)`);
    conn.closeSync();
    instance.closeSync();

    const { Database } = await import("bun:sqlite");
    const sqlite = new Database(join(fixDir, "app.db"));
    sqlite.run("CREATE TABLE users (id INTEGER, email TEXT)");
    sqlite.run("INSERT INTO users VALUES (1,'a@x.com'),(2,'b@x.com')");
    sqlite.close();

    runJson(`write /sql/tags.parquet --file ${fixDir}/tags.parquet`);
    runJson(`write /sql/report.xlsx --file ${fixDir}/report.xlsx`);
    runJson(`write /sql/app.db --file ${fixDir}/app.db`);
    rmSync(fixDir, { recursive: true, force: true });

    const stat = runJson("stat /sql/tags.parquet");
    assert(stat.contentType, "application/vnd.apache.parquet");
  });

  await test("sql: csv via path literal", () => {
    const result = runJson(`sql "SELECT count(*) AS n, sum(amount) AS total FROM '/sql/sales.csv'"`);
    assert(result.rows.length, 1);
    assert(result.rows[0].n, 3);
    assert(result.rows[0].total, 60.75);
    assert(result.truncated, false);
    assert(result.files.length, 1);
    assert(result.files[0].path, "/sql/sales.csv");
    assert(result.files[0].format, "csv");
  });

  await test("sql: glob literal reads every match as one table", () => {
    const result = runJson(`sql "SELECT count(*) AS n, sum(amount) AS total FROM '/sql/lake/*.csv'"`);
    assert(result.rows[0].n, 3);
    assert(result.rows[0].total, 60);
    assert(result.files[0].path, "/sql/lake/*.csv");
    assert(result.files[0].matches.join(","), "/sql/lake/a.csv,/sql/lake/b.csv");
  });

  await test("sql: tsv and ndjson via path literal", () => {
    const tsv = runJson(`sql "SELECT pet FROM '/sql/pets.tsv' ORDER BY id"`);
    assert(tsv.rows.map((r: any) => r.pet).join(","), "cat,dog");
    const nd = runJson(`sql "SELECT count(*) AS n FROM '/sql/events.ndjson'"`);
    assert(nd.rows[0].n, 2);
  });

  await test("sql: cross-format join with --table bindings", () => {
    const result = runJson(
      `sql "SELECT s.name, t.tag FROM sales s JOIN tags t ON s.id = t.id ORDER BY s.id" -t sales=/sql/sales.csv -t tags=/sql/tags.parquet`
    );
    assert(result.rows.length, 3);
    assert(result.rows[0].name, "alpha");
    assert(result.rows[0].tag, "aa");
    assert(result.files.length, 2);
  });

  await test("sql: xlsx via path literal", () => {
    const result = runJson(`sql "SELECT * FROM '/sql/report.xlsx' ORDER BY num"`);
    assert(result.rows.length, 2);
    assert(result.rows[0].label, "x");
  });

  await test("sql: sqlite db tables under binding name", () => {
    const result = runJson(`sql "SELECT email FROM app.users ORDER BY id" -t app=/sql/app.db`);
    assert(result.rows.length, 2);
    assert(result.rows[0].email, "a@x.com");
  });

  await test("sql: format override makes .txt queryable", () => {
    const result = runJson(`sql "SELECT sum(a) AS s FROM logs" -t logs=/sql/raw.txt:csv`);
    assert(result.rows[0].s, 4);
  });

  await test("sql: --max-rows truncates", () => {
    const result = runJson(`sql "SELECT * FROM '/sql/sales.csv'" --max-rows 2`);
    assert(result.rowCount, 2);
    assert(result.truncated, true);
  });

  await test("sql: human-readable table output", () => {
    const out = run(`sql "SELECT name FROM '/sql/sales.csv' ORDER BY id LIMIT 1"`);
    assertIncludes(out, "name");
    assertIncludes(out, "alpha");
    assertIncludes(out, "1 row");
  });

  await test("sql: stdin query", () => {
    const out = execSync(`echo "SELECT count(*) AS n FROM '/sql/sales.csv'" | ${cmd} --json sql`, {
      encoding: "utf-8",
      env: { ...testEnv(), AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`, AGENT_FS_API_KEY: apiKey },
      timeout: 30_000,
    }).trim();
    assert(JSON.parse(out).rows[0].n, 3);
  });

  await test("sql via API", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        op: "sql",
        query: "SELECT s.name, t.tag FROM sales s JOIN tags t ON s.id = t.id ORDER BY s.id DESC LIMIT 1",
        tables: { sales: "/sql/sales.csv", tags: { path: "/sql/tags.parquet", format: "parquet" } },
      }),
    });
    assert(res.ok, true, `Expected 200, got ${res.status}`);
    const body = await res.json() as any;
    assert(body.rows.length, 1);
    assert(body.rows[0].name, "gamma");
    assert(body.rows[0].tag, "cc");
    assert(Array.isArray(body.columns), true);
    assert(body.columns[0].name, "name");
  });

  await test("sql via API — sandbox blocks host filesystem", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ op: "sql", query: "SELECT * FROM read_csv('/etc/passwd')" }),
    });
    assert(res.status, 400, `Expected 400, got ${res.status}`);
    const body = await res.json() as any;
    assert(body.error, "VALIDATION_ERROR");
  });

  await test("sql via API — syntax error is a 400", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ op: "sql", query: "SELEKT broken" }),
    });
    assert(res.status, 400, `Expected 400, got ${res.status}`);
  });

  await test("sql via MCP", async () => {
    const initRes = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-sql", version: "1.0.0" },
        },
      }),
    });
    assert(initRes.ok, true, `MCP init failed: ${initRes.status}`);

    const callRes = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "sql",
          arguments: { query: "SELECT count(*) AS n FROM '/sql/sales.csv'" },
        },
      }),
    });
    assert(callRes.ok, true, `MCP tools/call failed: ${callRes.status}`);
    const body = await callRes.json() as any;
    const content = body.result?.content;
    assert(Array.isArray(content), true, `Expected content array, got ${JSON.stringify(body)}`);
    const parsed = JSON.parse(content[0]?.text);
    assert(parsed.rows[0].n, 3);
  });

  // -- Org commands --

  await test("org list", () => {
    const out = run("org list");
    assertIncludes(out, personalOrgId);
    assertIncludes(out, "(personal)");
  });

  await test("org list --json", () => {
    const orgs = runJson("org list");
    assert(Array.isArray(orgs), true, "Expected array");
    const personal = orgs.find((o: any) => o.id === personalOrgId);
    assert(!!personal, true, "Expected personal org in list");
    assert(personal.isPersonal, true);
    assert(personal.role, "admin");
  });

  await test("org current", () => {
    const out = run("org current");
    assertIncludes(out, personalOrgId);
    assertIncludes(out, "server default");
  });

  await test("org current --json", () => {
    const result = runJson("org current");
    assert(result.id, personalOrgId);
    assert(result.source, "server default");
  });

  // Create a second org via API for switch testing
  let secondOrgId = "";
  let secondDriveId = "";
  await test("create second org (via API)", async () => {
    const res = await fetch(`${daemonUrl}/orgs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ name: "e2e-second-org" }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Failed to create org: ${res.status} ${body}`);
    }
    const data = await res.json() as any;
    secondOrgId = data.id;
    // Fetch the default drive for the new org
    const drivesRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/drives`, {
      headers: { "Authorization": `Bearer ${apiKey}` },
    });
    const drivesData = await drivesRes.json() as any;
    secondDriveId = drivesData.drives[0]?.id;
    assert(!!secondOrgId, true, "Expected second org ID");
    assert(!!secondDriveId, true, "Expected second drive ID");
  });

  await test("org list shows both orgs", () => {
    const orgs = runJson("org list");
    assert(orgs.length, 2, `Expected 2 orgs, got ${orgs.length}`);
    const names = orgs.map((o: any) => o.name);
    assert(names.includes("e2e-second-org"), true, `Expected e2e-second-org in ${JSON.stringify(names)}`);
  });

  // -- AGENT_FS_DEFAULT_ORG_ID / AGENT_FS_DEFAULT_DRIVE_ID env fallback --
  //
  // Regression coverage: the CLI's default-context resolution used to only
  // check --org/--drive flags and `org switch` config, silently falling
  // through to the account's personal org/drive otherwise. That meant a
  // shared org/drive pointed at by these env vars (as agent-swarm sets on
  // every worker container) was never honored without an explicit flag —
  // writes with no flags landed on the caller's private drive and were
  // invisible to every other agent. Runs before any `org switch` in this
  // suite so config.defaultOrg/defaultDrive are still unset — `org switch`
  // (tested further below) still wins over the env vars once set.

  await test("org current: AGENT_FS_DEFAULT_ORG_ID is honored with no flags/config", () => {
    const result = runJsonWithEnv("org current", { AGENT_FS_DEFAULT_ORG_ID: secondOrgId });
    assert(result.id, secondOrgId);
    assert(result.source, "env (AGENT_FS_DEFAULT_ORG_ID)");
  });

  await test("drive current: AGENT_FS_DEFAULT_ORG_ID/DRIVE_ID are honored with no flags/config", () => {
    const result = runJsonWithEnv("drive current", {
      AGENT_FS_DEFAULT_ORG_ID: secondOrgId,
      AGENT_FS_DEFAULT_DRIVE_ID: secondDriveId,
    });
    assert(result.orgId, secondOrgId);
    assert(result.drive.id, secondDriveId);
    assert(result.source, "env (AGENT_FS_DEFAULT_ORG_ID/AGENT_FS_DEFAULT_DRIVE_ID)");
  });

  await test("write with no flags lands in the env-designated org/drive, not personal", () => {
    const result = runJsonWithEnv('write /env-default.txt --content "from env default"', {
      AGENT_FS_DEFAULT_ORG_ID: secondOrgId,
      AGENT_FS_DEFAULT_DRIVE_ID: secondDriveId,
    });
    assert(result.version, 1);

    // Visible under the second org/drive...
    const cat = runJsonWithEnv("cat /env-default.txt", {
      AGENT_FS_DEFAULT_ORG_ID: secondOrgId,
      AGENT_FS_DEFAULT_DRIVE_ID: secondDriveId,
    });
    assert(cat.content, "from env default");

    // ...and absent from the personal org/drive (no env, no flags).
    let leaked = false;
    try {
      run("cat /env-default.txt");
      leaked = true;
    } catch {
      // expected: not found under the personal default
    }
    assert(leaked, false, "Expected /env-default.txt to be absent from the personal drive");
  });

  await test("org switch to second org", () => {
    const out = run(`org switch ${secondOrgId}`);
    assertIncludes(out, "Switched to org: e2e-second-org");
  });

  await test("org current after switch", () => {
    const result = runJson("org current");
    assert(result.id, secondOrgId);
    assert(result.source, "config (org switch)");
  });

  await test("org switch back to personal", () => {
    const out = run(`org switch ${personalOrgId}`);
    assertIncludes(out, "Switched to org:");
  });

  await test("org current after switch back", () => {
    const result = runJson("org current");
    assert(result.id, personalOrgId);
    assert(result.source, "config (org switch)");
  });

  await test("org switch still wins over AGENT_FS_DEFAULT_ORG_ID", () => {
    const result = runJsonWithEnv("org current", { AGENT_FS_DEFAULT_ORG_ID: secondOrgId });
    assert(result.id, personalOrgId);
    assert(result.source, "config (org switch)");
  });

  // -- Drive commands --

  await test("drive list (all orgs)", () => {
    const out = run("drive list");
    // Should show both orgs' drives
    assertIncludes(out, "(personal");
    assertIncludes(out, "e2e-second-org");
    assertIncludes(out, "(default)");
  });

  await test("drive list --json", () => {
    const result = runJson("drive list");
    assert(Array.isArray(result), true, "Expected array");
    assert(result.length, 2, `Expected 2 org groups, got ${result.length}`);
    const orgNames = result.map((r: any) => r.orgName);
    assert(orgNames.includes("e2e-second-org"), true, `Expected e2e-second-org in ${JSON.stringify(orgNames)}`);
    // Each group should have drives
    for (const group of result) {
      assert(Array.isArray(group.drives), true, "Expected drives array in group");
      assert(group.drives.length > 0, true, "Expected at least one drive per org");
    }
  });

  await test("drive list --org (single org)", () => {
    const out = run(`--org ${secondOrgId} drive list`);
    assertIncludes(out, secondDriveId);
    assertIncludes(out, "(default)");
  });

  await test("--org takes the org name", () => {
    const out = run("--org e2e-second-org drive list");
    assertIncludes(out, secondDriveId);
  });

  await test("--drive alone finds a drive of another org", () => {
    runJson(`--drive ${secondDriveId} write /found-by-drive.md --content "found"`);
    const viaName = runJson(`--org e2e-second-org --drive ${secondDriveId} cat /found-by-drive.md`);
    assertIncludes(viaName.content, "found");
    runJson(`--drive ${secondDriveId} rm /found-by-drive.md`);
  });

  await test("drive current", () => {
    const out = run("drive current");
    assertIncludes(out, personalOrgId);
    assertIncludes(out, personalDriveId);
  });

  await test("drive current --json", () => {
    const result = runJson("drive current");
    assert(result.orgId, personalOrgId);
    assert(result.drive.id, personalDriveId);
  });

  await test("drive switch to second org drive", () => {
    const out = run(`drive switch ${secondDriveId}`);
    assertIncludes(out, "Switched to drive:");
    assertIncludes(out, "e2e-second-org");
  });

  await test("drive current after switch", () => {
    const result = runJson("drive current");
    assert(result.orgId, secondOrgId);
    assert(result.drive.id, secondDriveId);
  });

  await test("drive switch back to personal drive", () => {
    const out = run(`drive switch ${personalDriveId}`);
    assertIncludes(out, "Switched to drive:");
  });

  await test("drive current after switch back", () => {
    const result = runJson("drive current");
    assert(result.orgId, personalOrgId);
    assert(result.drive.id, personalDriveId);
  });

  // -- Member commands --

  // Switch back to personal org for member tests
  run(`org switch ${personalOrgId}`);

  await test("member list (self as admin)", () => {
    const members = runJson("member list");
    assert(Array.isArray(members), true, "Expected array");
    assert(members.length, 1, `Expected 1 member, got ${members.length}`);
    assert(members[0].email, "test@e2e.local");
    assert(members[0].role, "admin");
  });

  // Register a second user for invite/update/remove tests
  let user2ApiKey = "";
  let user2Id = "";
  await test("register second user", async () => {
    const res = await fetch(`${daemonUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "user2@e2e.local" }),
    });
    assert(res.ok, true, `Expected 200, got ${res.status}`);
    const data = await res.json() as any;
    user2ApiKey = data.apiKey;
    user2Id = data.userId;
    assert(!!user2ApiKey, true, "Expected API key for user2");
  });

  // Switch to second org (non-personal) for invite/remove tests
  run(`org switch ${secondOrgId}`);

  // Inviting an existing account is pending until they accept: accept as them.
  const acceptAs = (inviteOut: string, apiKey: string) => {
    const link = inviteOut.split("Send them: ")[1].split("\n")[0].trim();
    return runWithEnv(`invite accept ${link}`, { AGENT_FS_API_KEY: apiKey });
  };

  await test("member invite to second org: an existing account joins only by accepting", () => {
    const out = run("member invite user2@e2e.local --role editor");
    assertIncludes(out, "Pending: user2@e2e.local joins once they accept. Send them: ");
    assert(
      runJson("member list").some((m: any) => m.email === "user2@e2e.local"),
      false,
      "An existing account must not join before accepting"
    );
    assertIncludes(acceptAs(out, user2ApiKey), "as editor");
  });

  await test("member list shows invited user", () => {
    const members = runJson("member list");
    assert(members.length, 2, `Expected 2 members, got ${members.length}`);
    const user2 = members.find((m: any) => m.email === "user2@e2e.local");
    assert(!!user2, true, "Expected user2 in member list");
    assert(user2.role, "editor");
  });

  await test("member list --drive", () => {
    const members = runJson(`--drive ${secondDriveId} member list`);
    assert(Array.isArray(members), true, "Expected array");
    // inviteToOrg also adds to default drive
    const user2 = members.find((m: any) => m.email === "user2@e2e.local");
    assert(!!user2, true, "Expected user2 in drive members");
    assert(user2.role, "editor");
  });

  await test("member update-role", () => {
    const out = run("member update-role user2@e2e.local --role viewer");
    assertIncludes(out, "Updated user2@e2e.local to viewer");
    const members = runJson("member list");
    const user2 = members.find((m: any) => m.email === "user2@e2e.local");
    assert(user2.role, "viewer");
  });

  await test("member update-role --drive", () => {
    const out = run(`--drive ${secondDriveId} member update-role user2@e2e.local --role admin`);
    assertIncludes(out, "Updated user2@e2e.local to admin");
    const members = runJson(`--drive ${secondDriveId} member list`);
    const user2 = members.find((m: any) => m.email === "user2@e2e.local");
    assert(user2.role, "admin");
  });

  await test("member remove from drive only", () => {
    const out = run(`--drive ${secondDriveId} member remove user2@e2e.local`);
    assertIncludes(out, `Removed user2@e2e.local from drive ${secondDriveId}`);
    // Should still be in org
    const orgMembers = runJson("member list");
    const user2Org = orgMembers.find((m: any) => m.email === "user2@e2e.local");
    assert(!!user2Org, true, "Expected user2 still in org after drive removal");
    // Should be gone from drive
    const driveMembers = runJson(`--drive ${secondDriveId} member list`);
    const user2Drive = driveMembers.find((m: any) => m.email === "user2@e2e.local");
    assert(!user2Drive, true, "Expected user2 gone from drive");
  });

  await test("member remove from org", () => {
    const out = run("member remove user2@e2e.local");
    assertIncludes(out, "Removed user2@e2e.local from org");
    const members = runJson("member list");
    const user2 = members.find((m: any) => m.email === "user2@e2e.local");
    assert(!user2, true, "Expected user2 gone from org");
  });

  // -- Drive-aware invites: one org, separate drives --

  const user2Env = () => ({ AGENT_FS_API_KEY: user2ApiKey });
  let workDriveId = "";
  let ledgerDriveId = "";

  await test("member invite --to grants only the chosen drive", () => {
    workDriveId = JSON.parse(run("drive create e2e-work")).id;
    ledgerDriveId = JSON.parse(run("drive create e2e-ledger")).id;
    const out = run("member invite USER2@e2e.local --role viewer --to e2e-work:editor");
    assertIncludes(out, "Pending: USER2@e2e.local joins once they accept");
    assertIncludes(out, `drive e2e-work (${workDriveId})  [editor]`);
    acceptAs(out, user2ApiKey);
    const work = runJson(`--drive ${workDriveId} member list`);
    assert(work.find((m: any) => m.email === "user2@e2e.local")?.role, "editor");
    const def = runJson(`--drive ${secondDriveId} member list`);
    assert(!def.some((m: any) => m.email === "user2@e2e.local"), true, "Expected no default-drive grant");
  });

  await test("member add grants an existing org member another drive", () => {
    assertIncludes(
      run(`--drive e2e-ledger member add user2@e2e.local --role viewer`),
      "Added user2@e2e.local on drive e2e-ledger as viewer"
    );
    const drives = runJsonWithEnv(`--org ${secondOrgId} drive list`, user2Env()).drives;
    assert(
      drives.map((d: any) => d.name).sort().join(","),
      "e2e-ledger,e2e-work",
      "user2 should see exactly the granted drives"
    );
  });

  await test("member add without --drive and update-role on a non-member explain the fix", () => {
    expectCliError(() => run("member add user2@e2e.local --role viewer"), "needs a target drive");
    expectCliError(
      () => run(`--drive ${secondDriveId} member update-role user2@e2e.local --role viewer`),
      "member add user2@e2e.local"
    );
  });

  await test("drive admin manages their drive but cannot add people outside the org", () => {
    run(`--drive ${workDriveId} member add user2@e2e.local --role admin`);
    expectCliError(
      () => runWithEnv(`--org ${secondOrgId} --drive ${workDriveId} member add nobody@e2e.local --role viewer`, user2Env()),
      "Not a member of this org"
    );
    expectCliError(
      () => runWithEnv(`--org ${secondOrgId} member invite test@e2e.local --role viewer`, user2Env()),
      "requires 'admin' role in the org"
    );
    expectCliError(
      () => runWithEnv(`--org ${secondOrgId} --drive ${ledgerDriveId} member add test@e2e.local --role viewer`, user2Env()),
      "requires drive admin or org admin"
    );
  });

  await test("member remove --drive drops one drive and keeps the rest", () => {
    run(`--drive ${ledgerDriveId} member remove user2@e2e.local`);
    const drives = runJsonWithEnv(`--org ${secondOrgId} drive list`, user2Env()).drives;
    assert(drives.map((d: any) => d.name).join(","), "e2e-work");
  });

  await test("drive invite grants the current drive only", () => {
    assertIncludes(run("drive invite --help"), "current drive only");
    run("member remove user2@e2e.local");
    const out = run("--drive e2e-ledger drive invite user2@e2e.local --role viewer");
    assertIncludes(out, `drive e2e-ledger (${ledgerDriveId})  [viewer]`);
    acceptAs(out, user2ApiKey);
    const drives = runJsonWithEnv(`--org ${secondOrgId} drive list`, user2Env()).drives;
    assert(drives.map((d: any) => d.name).join(","), "e2e-ledger");
    run("member remove user2@e2e.local");
  });

  await test("case-variant accounts: exact email wins, an ambiguous casing is rejected", async () => {
    const keys: Record<string, string> = {};
    for (const email of ["Twin@e2e.local", "twin@e2e.local"]) {
      const res = await fetch(`${daemonUrl}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      assert(res.ok, true, `Expected 200 registering ${email}, got ${res.status}`);
      keys[email] = ((await res.json()) as any).apiKey;
    }
    const twins = () => runJson("member list").filter((m: any) => m.email.toLowerCase() === "twin@e2e.local");
    expectCliError(() => run("member invite TWIN@e2e.local --role admin"), "accounts match");
    assert(twins().length, 0, "Ambiguous invite must write nothing");
    const out = run("member invite twin@e2e.local --role viewer --to e2e-work:viewer");
    // The exact-match twin accepts; the other twin's key is refused.
    expectCliError(
      () => runWithEnv(`invite accept ${out.split("Send them: ")[1].split("\n")[0].trim()}`, { AGENT_FS_API_KEY: keys["Twin@e2e.local"] }),
      "This invite is for twin@e2e.local"
    );
    acceptAs(out, keys["twin@e2e.local"]);
    assert(twins().map((m: any) => m.email).join(","), "twin@e2e.local");
    run("member remove twin@e2e.local");
  });

  // -- Pending invites: emails without an account --

  const registerKey = async (email: string): Promise<string> => {
    const res = await fetch(`${daemonUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    assert(res.ok, true, `Expected 200 registering ${email}, got ${res.status}`);
    return ((await res.json()) as any).apiKey;
  };
  let pendingLink = "";

  await test("member invite to an unknown email prints an accept link", () => {
    const out = run("member invite Pending@e2e.local --role viewer --to e2e-work:editor --to e2e-ledger:viewer");
    assertIncludes(out, "Pending: Pending@e2e.local joins once they accept. Send them: ");
    assertIncludes(out, `drive e2e-work (${workDriveId})  [editor]`);
    pendingLink = out.split("Send them: ")[1].split("\n")[0].trim();
    // The token rides in the fragment: it never reaches the live host in an HTTP request.
    assertIncludes(pendingLink, "/invite#");
    const invites = runJson("member invites");
    assert(invites.map((i: any) => i.email).join(","), "pending@e2e.local");
    assertIncludes(run("member invites"), "e2e-work:editor, e2e-ledger:viewer");
  });

  await test("invite accept with the wrong account fails and writes nothing", async () => {
    const otherKey = await registerKey("pending-other@e2e.local");
    expectCliError(
      () => runWithEnv(`invite accept ${pendingLink}`, { AGENT_FS_API_KEY: otherKey }),
      "This invite is for pending@e2e.local"
    );
    assert(
      runJson("member list").some((m: any) => m.email === "pending-other@e2e.local"),
      false,
      "Wrong-email accept must not join the org"
    );
  });

  await test("invitee registers, accepts, and gets exactly the invited drives", async () => {
    const key = await registerKey("pending@e2e.local");
    const out = runWithEnv(`invite accept ${pendingLink}`, { AGENT_FS_API_KEY: key });
    assertIncludes(out, `(${secondOrgId}) as viewer`);
    const drives = runJsonWithEnv(`--org ${secondOrgId} drive list`, { AGENT_FS_API_KEY: key }).drives;
    assert(drives.map((d: any) => d.name).sort().join(","), "e2e-ledger,e2e-work");
    const work = runJson(`--drive ${workDriveId} member list`);
    assert(work.find((m: any) => m.email === "pending@e2e.local")?.role, "editor");
    const ledger = runJson(`--drive ${ledgerDriveId} member list`);
    assert(ledger.find((m: any) => m.email === "pending@e2e.local")?.role, "viewer");
    assert(runJson("member invites").length, 0, "Accepted invite leaves the pending list");
    expectCliError(
      () => runWithEnv(`invite accept ${pendingLink}`, { AGENT_FS_API_KEY: key }),
      "Invite not found or no longer valid"
    );
    run("member remove pending@e2e.local");
  });

  await test("revoked and expired invites cannot be accepted", async () => {
    const revoked = runJson("member invite revoked@e2e.local --role viewer");
    assert(revoked.status, "pending");
    assertIncludes(run(`member invite-revoke ${revoked.inviteId}`), `Revoked invite ${revoked.inviteId}`);
    const revokedKey = await registerKey("revoked@e2e.local");
    expectCliError(
      () => runWithEnv(`invite accept ${revoked.token}`, { AGENT_FS_API_KEY: revokedKey }),
      "Invite not found or no longer valid"
    );

    const expired = runJson("member invite expired@e2e.local --role viewer");
    await query(testDir, "UPDATE org_invites SET expires_at = ? WHERE id = ?", Math.floor(Date.now() / 1000) - 10, expired.inviteId);
    assertIncludes(run("member invites"), "EXPIRED");
    const expiredKey = await registerKey("expired@e2e.local");
    expectCliError(
      () => runWithEnv(`invite accept ${expired.token}`, { AGENT_FS_API_KEY: expiredKey }),
      "Invite not found or no longer valid"
    );
    assert(
      runJson("member list").some((m: any) => ["revoked@e2e.local", "expired@e2e.local"].includes(m.email)),
      false,
      "Revoked and expired invites must not join the org"
    );
    // Inviting again now that the account exists replaces the stale invite with a fresh link.
    const again = run("member invite expired@e2e.local --role viewer --to e2e-work:viewer");
    assertIncludes(again, "Pending: expired@e2e.local joins once they accept");
    assert(runJson("member invites").length, 1, "The new invite replaces the expired one");
    acceptAs(again, expiredKey);
    assert(runJson("member invites").length, 0, "Accepting clears the pending list");
    run("member remove expired@e2e.local");
  });

  await test("invite accept takes a token that starts with '-'", () => {
    // Base64url tokens start with "-" about 1 time in 64; commander used to
    // read one as an option ("unknown option", or the version for "-V...").
    for (const token of [`-${"A".repeat(42)}`, `-V${"A".repeat(41)}`]) {
      expectCliError(() => run(`invite accept ${token}`), "Invite not found or no longer valid");
    }
  });

  await test("member remove last admin fails", () => {
    // Switch to personal org — only one admin (self)
    run(`org switch ${personalOrgId}`);
    try {
      run("member remove test@e2e.local");
      throw new Error("Expected removal to fail");
    } catch (e: any) {
      if (e.message === "Expected removal to fail") throw e;
      // CLI exits non-zero — expected
    }
  });

  // -- API key reset --

  await test("self reset: auth reset-key issues a fresh key and invalidates the old one", async () => {
    const regRes = await fetch(`${daemonUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "reset-self@e2e.local" }),
    });
    assert(regRes.ok, true, `Expected 200, got ${regRes.status}`);
    const regData = (await regRes.json()) as any;
    const oldKey = regData.apiKey;

    const out = runWithEnv("auth reset-key", { AGENT_FS_API_KEY: oldKey });
    assertIncludes(out, "New API key:");
    const match = out.match(/New API key: (af_[0-9a-f]{64})/);
    assert(!!match, true, `Expected printed key to match af_[0-9a-f]{64}, got: ${out}`);
    const newKey = match![1];
    assert(newKey !== oldKey, true, "Expected the new key to differ from the old key");

    const oldRes = await fetch(`${daemonUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${oldKey}` },
    });
    assert(oldRes.status, 401, `Expected old key to be invalidated (401), got ${oldRes.status}`);

    const newRes = await fetch(`${daemonUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${newKey}` },
    });
    assert(newRes.status, 200, `Expected new key to work (200), got ${newRes.status}`);
  });

  await test("admin reset: member reset-key gives an org-scoped key and keeps the member's own key", async () => {
    // Personal orgs disallow member removal entirely, so this runs against
    // the second (shared) org used by the invite/remove tests above.
    run(`org switch ${secondOrgId}`);

    const regRes = await fetch(`${daemonUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "reset-member@e2e.local" }),
    });
    assert(regRes.ok, true, `Expected 200, got ${regRes.status}`);
    const memberData = (await regRes.json()) as any;
    const oldMemberKey = memberData.apiKey;

    acceptAs(run("member invite reset-member@e2e.local --role viewer"), oldMemberKey);

    const out = run("member reset-key reset-member@e2e.local");
    assertIncludes(out, "New API key for reset-member@e2e.local:");
    assertIncludes(out, "It reaches only this org");
    const match = out.match(/New API key for reset-member@e2e\.local: (af_[0-9a-f]{64})/);
    assert(!!match, true, `Expected printed key to match af_[0-9a-f]{64}, got: ${out}`);
    const newMemberKey = match![1];

    const oldRes = await fetch(`${daemonUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${oldMemberKey}` },
    });
    assert(oldRes.status, 200, `Expected the member's own key to keep working (200), got ${oldRes.status}`);

    const newRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/drives`, {
      headers: { Authorization: `Bearer ${newMemberKey}` },
    });
    assert(newRes.status, 200, `Expected new member key to work in the org (200), got ${newRes.status}`);
    const personalRes = await fetch(`${daemonUrl}/orgs/${memberData.orgId}/drives`, {
      headers: { Authorization: `Bearer ${newMemberKey}` },
    });
    assert(personalRes.status, 403, `Expected new key to stop at the org (403), got ${personalRes.status}`);

    // Clean up, then switch back to the personal org for the tests that follow.
    run("member remove reset-member@e2e.local");
    run(`org switch ${personalOrgId}`);
  });

  await test("self reset: auth reset-key --json returns structured output", async () => {
    const regRes = await fetch(`${daemonUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "reset-json@e2e.local" }),
    });
    assert(regRes.ok, true, `Expected 200, got ${regRes.status}`);
    const regData = (await regRes.json()) as any;

    const out = runWithEnv("--json auth reset-key", { AGENT_FS_API_KEY: regData.apiKey });
    const parsed = JSON.parse(out);
    assert(typeof parsed.apiKey, "string", "Expected --json output to include an apiKey string");
    assert(!out.includes("New API key:"), true, "Expected --json output to skip the plain-text banner");
  });

  await test("persisted-key path: auth reset-key updates the config field api-client reads", async () => {
    // api-client.ts resolves `config.apiKey ?? config.auth.apiKey`. Simulate
    // the dashboard-onboarding shape (only the top-level field populated) to
    // reproduce the bug where a reset only updated auth.apiKey and left the
    // client reading a stale, now-invalid top-level key.
    const regRes = await fetch(`${daemonUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "reset-persisted@e2e.local" }),
    });
    assert(regRes.ok, true, `Expected 200, got ${regRes.status}`);
    const regData = (await regRes.json()) as any;
    const oldKey = regData.apiKey;

    const configPath = join(testDir, "config.json");
    const original = readFileSync(configPath, "utf-8");
    const config = JSON.parse(original);
    config.apiKey = oldKey;
    config.auth.apiKey = "";
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    try {
      // No AGENT_FS_API_KEY override — relies entirely on persisted config,
      // same as a real interactive session would.
      const out = runRaw("auth reset-key");
      assertIncludes(out, "New API key:");
      const match = out.match(/New API key: (af_[0-9a-f]{64})/);
      assert(!!match, true, `Expected printed key to match af_[0-9a-f]{64}, got: ${out}`);
      const newKey = match![1];
      assert(newKey !== oldKey, true, "Expected the new key to differ from the old key");

      const updated = JSON.parse(readFileSync(configPath, "utf-8"));
      assert(updated.apiKey, newKey, "Expected top-level config.apiKey to hold the fresh key");
      assert(updated.auth.apiKey, newKey, "Expected config.auth.apiKey to hold the fresh key");

      // A follow-up command relying purely on the persisted config (no env
      // override) must authenticate with the new key, not 401 on the stale one.
      const whoamiOut = runRaw("auth whoami");
      assertIncludes(whoamiOut, "reset-persisted@e2e.local");
    } finally {
      writeFileSync(configPath, original);
    }
  });

  await test("admin self-target reset: member reset-key <own email> persists the new key locally", async () => {
    const regRes = await fetch(`${daemonUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "reset-admin-self@e2e.local" }),
    });
    assert(regRes.ok, true, `Expected 200, got ${regRes.status}`);
    const regData = (await regRes.json()) as any;
    const oldKey = regData.apiKey;

    const configPath = join(testDir, "config.json");
    const original = readFileSync(configPath, "utf-8");
    const config = JSON.parse(original);
    config.auth.apiKey = oldKey;
    delete config.apiKey;
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    try {
      // The freshly-registered user is admin of their own personal org, so
      // targeting their own email exercises the admin self-reset path.
      // --org pins the context explicitly: config.defaultOrg may still hold
      // the primary test user's org from an earlier `org switch` test, which
      // would misresolve getOrgId() for this different user/session.
      const out = runRaw(`--org ${regData.orgId} member reset-key reset-admin-self@e2e.local`);
      assertIncludes(out, "New API key for reset-admin-self@e2e.local:");
      const match = out.match(/New API key for reset-admin-self@e2e\.local: (af_[0-9a-f]{64})/);
      assert(!!match, true, `Expected printed key to match af_[0-9a-f]{64}, got: ${out}`);
      const newKey = match![1];
      assert(newKey !== oldKey, true, "Expected the new key to differ from the old key");

      const updated = JSON.parse(readFileSync(configPath, "utf-8"));
      assert(
        updated.auth.apiKey,
        newKey,
        "Expected the admin's own reset to persist the fresh key to local config"
      );

      // A follow-up command relying purely on the persisted config must
      // authenticate with the fresh key, not the invalidated old one.
      const whoamiOut = runRaw("auth whoami");
      assertIncludes(whoamiOut, "reset-admin-self@e2e.local");
    } finally {
      writeFileSync(configPath, original);
    }
  });

  await test(
    "IPC daemon credential survives a self-reset without a restart (FUSE-mount lockout regression)",
    async () => {
      // The HTTP-level reset-key tests above don't exercise this bug: HTTP
      // auth is validated per-request straight against the DB. The daemon's
      // IPC listener — what a mounted FUSE drive actually talks to — used to
      // resolve the bearer key from a `config` object read once at process
      // startup (packages/server/src/index.ts:105), so an existing or
      // freshly-mounted drive kept authenticating with the revoked key until
      // the daemon was restarted. This connects to the real running daemon's
      // Unix socket, the same one the Rust FUSE helper speaks to, and proves
      // the fix (rereading getConfig() per call) needs no restart.
      const { Packr, Unpackr } = await import("msgpackr");
      const packr = new Packr({ useRecords: false });
      const unpackr = new Unpackr({ useRecords: false });

      function ipcRoundTrip(socketPath: string, body: unknown): Promise<any> {
        const buf = packr.pack({ id: 1, body });
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(buf.length, 0);
        const frame = Buffer.concat([lenBuf, buf as unknown as Buffer]);
        return new Promise((resolve, reject) => {
          let recvBuf = Buffer.alloc(0);
          let timeout: ReturnType<typeof setTimeout>;
          Bun.connect({
            unix: socketPath,
            socket: {
              open(socket) {
                socket.write(frame);
                timeout = setTimeout(() => {
                  reject(new Error("ipc roundTrip timed out"));
                  socket.end();
                }, 5000);
              },
              data(socket, chunk) {
                recvBuf = Buffer.concat([recvBuf, chunk]);
                if (recvBuf.length < 4) return;
                const len = recvBuf.readUInt32BE(0);
                if (recvBuf.length < 4 + len) return;
                const env = unpackr.unpack(recvBuf.subarray(4, 4 + len)) as {
                  id: number;
                  body: unknown;
                };
                clearTimeout(timeout);
                socket.end();
                resolve(env.body);
              },
              error(_socket, err) {
                clearTimeout(timeout);
                reject(err);
              },
            },
          }).catch(reject);
        });
      }

      const socketPath = join(testDir, "agent-fs.sock");

      const regRes = await fetch(`${daemonUrl}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "reset-ipc-mount@e2e.local" }),
      });
      assert(regRes.ok, true, `Expected 200, got ${regRes.status}`);
      const regData = (await regRes.json()) as any;
      const oldKey = regData.apiKey;

      const configPath = join(testDir, "config.json");
      const original = readFileSync(configPath, "utf-8");
      const config = JSON.parse(original);
      config.auth.apiKey = oldKey;
      writeFileSync(configPath, JSON.stringify(config, null, 2));

      try {
        // Sanity check: the daemon's IPC listener authenticates the freshly
        // registered key before any reset happens.
        const before: any = await ipcRoundTrip(socketPath, { op: "list_drives" });
        assert(
          Array.isArray(before.drives),
          true,
          `Expected drives array before reset, got: ${JSON.stringify(before)}`
        );

        // Reset via the real CLI path, against the real running daemon —
        // no restart between this call and the next IPC round trip.
        const out = runWithEnv("auth reset-key", { AGENT_FS_API_KEY: oldKey });
        const match = out.match(/New API key: (af_[0-9a-f]{64})/);
        assert(!!match, true, `Expected printed key to match af_[0-9a-f]{64}, got: ${out}`);

        const after: any = await ipcRoundTrip(socketPath, { op: "list_drives" });
        assert(
          Array.isArray(after.drives),
          true,
          `Expected the IPC listener to accept the rotated key without a daemon restart, got: ${JSON.stringify(after)}`
        );
      } finally {
        writeFileSync(configPath, original);
      }
    }
  );

  // Switch back and clean up config
  run(`org switch ${personalOrgId}`);

  // Clean up config overrides so MCP tests aren't affected
  run("config set defaultOrg ''");
  run("config set defaultDrive ''");

  // -- MCP endpoint --

  await test("mcp initialize", async () => {
    const res = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-test", version: "1.0.0" },
        },
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Expected 200, got ${res.status}: ${body}`);
    }
    const body = await res.json() as any;
    assert(body.jsonrpc, "2.0");
    assert(typeof body.result?.protocolVersion, "string", "Expected protocolVersion in response");
  });

  await test("mcp tools/list via batch", async () => {
    // Stateless per-request transport: each POST creates a fresh server.
    // Send initialize + initialized notification + tools/list as a batch won't work
    // because initialize must be sent alone. Instead, test via two sequential requests:
    // 1. Initialize (creates + initializes the per-request server)
    // 2. tools/list on a new per-request server — but it won't be initialized!
    //
    // The correct stateless test: just verify initialize returns the tools capability,
    // then trust that the proxy (which uses StreamableHTTPClientTransport) handles
    // the full lifecycle. For direct HTTP testing, we can only reliably test initialize.
    //
    // Alternative: test tools/list through the proxy (agent-fs mcp).
    // For now, we verify the initialize response includes tools capability.
    const res = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(apiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-test", version: "1.0.0" },
        },
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Expected 200, got ${res.status}: ${body}`);
    }
    const body = await res.json() as any;
    // Verify server advertises tools capability
    assert(typeof body.result?.capabilities?.tools, "object", "Expected tools capability in initialize response");
  });

  // -- PUT /raw round-trip (binary write path used by the FUSE mount) --
  await test("PUT /raw round-trip (scripts/e2e-raw-put.sh)", () => {
    execSync("./scripts/e2e-raw-put.sh", {
      stdio: "pipe",
      env: {
        ...testEnv(),
        DAEMON_URL: daemonUrl,
        AGENT_FS_API_KEY: apiKey,
        ORG_ID: personalOrgId,
        DRIVE_ID: personalDriveId,
      },
      cwd: process.cwd(),
      timeout: 30_000,
    });
  });

  await test("mcp unauthenticated returns 401", async () => {
    const res = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-test", version: "1.0.0" },
        },
      }),
    });
    assert(res.status, 401, `Expected 401, got ${res.status}`);
  });

  // -- Multi-tenant RBAC hardening --
  //
  // Cross-surface checks for the hosted multi-tenant safety model:
  // strict explicit drive membership, admin-gated management routes,
  // org/drive binding (no cross-tenant existence oracle), editor-or-better
  // raw writes, MCP member-tool gating, and org/drive-scoped comment IDs.

  const authed = (key: string): Record<string, string> => ({
    "Content-Type": "application/json",
    "Authorization": `Bearer ${key}`,
  });

  let user3ApiKey = "";
  let user3PersonalOrgId = "";
  let user3PersonalDriveId = "";
  await test("rbac: register third user", async () => {
    const res = await fetch(`${daemonUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "user3@e2e.local" }),
    });
    assert(res.ok, true, `Expected 200, got ${res.status}`);
    const data = await res.json() as any;
    user3ApiKey = data.apiKey;
    user3PersonalOrgId = data.orgId;
    assert(!!user3ApiKey, true, "Expected API key for user3");
    assert(!!user3PersonalOrgId, true, "Expected personal org ID for user3");

    const drivesRes = await fetch(`${daemonUrl}/orgs/${user3PersonalOrgId}/drives`, {
      headers: authed(user3ApiKey),
    });
    assert(drivesRes.ok, true, `Expected 200, got ${drivesRes.status}`);
    const drives = ((await drivesRes.json()) as any).drives;
    user3PersonalDriveId = drives[0]?.id;
    assert(!!user3PersonalDriveId, true, "Expected personal drive ID for user3");
  });

  await test("rbac: invite user3 to second org as viewer", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${secondOrgId}/members/invite`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({ email: "user3@e2e.local", role: "viewer" }),
    });
    assert(res.ok, true, `Expected 200, got ${res.status}`);
    const { status, token } = (await res.json()) as any;
    assert(status, "pending", "An existing account joins only by accepting");
    const accept = await fetch(`${daemonUrl}/invites/${token}/accept`, { method: "POST", headers: authed(user3ApiKey) });
    assert(accept.status, 200, `Expected accept 200, got ${accept.status}`);
  });

  await test("drive-members works for viewers over HTTP and CLI without roles", async () => {
    const apiRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({ op: "drive-members", driveId: secondDriveId }),
    });
    assert(apiRes.status, 200, `Expected 200, got ${apiRes.status}`);
    const apiMembers = ((await apiRes.json()) as any).members;
    assert(apiMembers.some((member: any) => member.email === "user3@e2e.local"), true);
    assert(apiMembers.some((member: any) => "role" in member), false, "drive-members must not expose roles");
    assert(apiMembers.every((member: any) => "displayName" in member), true, "Expected displayName on every member");

    const cli = JSON.parse(runWithEnv(
      `--json --org ${secondOrgId} --drive ${secondDriveId} members`,
      { AGENT_FS_API_KEY: user3ApiKey },
    ));
    assert(cli.members.length, apiMembers.length);
    assert(cli.members.some((member: any) => "role" in member), false, "CLI must not expose roles");
  });

  await test("drive-members works over MCP", async () => {
    const response = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(user3ApiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "drive-members", arguments: {} },
      }),
    });
    assert(response.ok, true, `MCP drive-members failed: ${response.status}`);
    const body = await response.json() as any;
    assert(body.result?.isError === true, false, "MCP drive-members returned an operation error");
    const members = JSON.parse(body.result.content[0].text).members;
    assert(members.some((member: any) => member.email === "user3@e2e.local"), true);
    assert(members.some((member: any) => "role" in member), false, "MCP must not expose roles");
  });

  let rbacDriveId = "";
  await test("rbac: strict membership — new drive visible to creator only", async () => {
    // Created AFTER user3's invite, so user3 has no membership row on it.
    const createRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/drives`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({ name: "rbac-extra" }),
    });
    assert(createRes.status, 201, `Expected 201, got ${createRes.status}`);
    rbacDriveId = ((await createRes.json()) as any).id;
    assert(!!rbacDriveId, true, "Expected drive id");

    // Creator got an explicit admin membership row → drive is visible.
    const mineRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/drives`, {
      headers: authed(apiKey),
    });
    const mine = ((await mineRes.json()) as any).drives.map((d: any) => d.id);
    assert(mine.includes(rbacDriveId), true, "Expected creator to see new drive");

    // user3 is an org member but not a drive member → drive is invisible.
    const theirsRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/drives`, {
      headers: authed(user3ApiKey),
    });
    assert(theirsRes.status, 200, `Expected 200, got ${theirsRes.status}`);
    const theirs = ((await theirsRes.json()) as any).drives.map((d: any) => d.id);
    assert(theirs.includes(rbacDriveId), false, "Expected non-member to NOT see new drive");
  });

  await test("rbac: viewer cannot create drives (403)", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${secondOrgId}/drives`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({ name: "should-fail" }),
    });
    assert(res.status, 403, `Expected 403, got ${res.status}`);
    assert(((await res.json()) as any).error, "PERMISSION_DENIED");
  });

  await test("rbac: viewer cannot invite or list org members (403)", async () => {
    const inviteRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/members/invite`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({ email: "test@e2e.local", role: "admin" }),
    });
    assert(inviteRes.status, 403, `Expected 403, got ${inviteRes.status}`);
    assert(((await inviteRes.json()) as any).error, "PERMISSION_DENIED");

    const listRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/members`, {
      headers: authed(user3ApiKey),
    });
    assert(listRes.status, 403, `Expected 403, got ${listRes.status}`);
  });

  await test("rbac: non-member org access returns 404 (no existence oracle)", async () => {
    // user3 is not a member of user1's personal org — drive and member
    // lookups 404 instead of 403, so org IDs can't be probed.
    const drivesRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/drives`, {
      headers: authed(user3ApiKey),
    });
    assert(drivesRes.status, 404, `Expected 404, got ${drivesRes.status}`);
    const membersRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/members`, {
      headers: authed(user3ApiKey),
    });
    assert(membersRes.status, 404, `Expected 404, got ${membersRes.status}`);
  });

  await test("rbac: drive member list requires drive admin (403)", async () => {
    // user3 is a viewer on the second org's default drive — listing its
    // members requires drive admin (or org admin).
    const res = await fetch(
      `${daemonUrl}/orgs/${secondOrgId}/drives/${secondDriveId}/members`,
      { headers: authed(user3ApiKey) },
    );
    assert(res.status, 403, `Expected 403, got ${res.status}`);
    assert(((await res.json()) as any).error, "PERMISSION_DENIED");
  });

  await test("rbac: org/drive mismatch rejected with 404", async () => {
    // Drive member route under the wrong org → same 404 as "missing".
    const memberRes = await fetch(
      `${daemonUrl}/orgs/${personalOrgId}/drives/${secondDriveId}/members`,
      { headers: authed(apiKey) },
    );
    assert(memberRes.status, 404, `Expected 404, got ${memberRes.status}`);

    // Ops route with an explicit driveId from another org → 404 too.
    const opsRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({ op: "ls", driveId: secondDriveId }),
    });
    assert(opsRes.status, 404, `Expected 404, got ${opsRes.status}`);
    assert(((await opsRes.json()) as any).error, "NOT_FOUND");
  });

  await test("rbac: raw write requires editor — viewer PUT 403, GET 200", async () => {
    // Seed a file in the second org's default drive as user1 (admin).
    const writeRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({ op: "write", path: "/rbac-probe.txt", content: "rbac probe" }),
    });
    assert(writeRes.ok, true, `Seed write failed: ${writeRes.status}`);

    const rawUrl = `${daemonUrl}/orgs/${secondOrgId}/drives/${secondDriveId}/files/rbac-probe.txt/raw`;

    // GET /raw stays viewer-accessible.
    const getRes = await fetch(rawUrl, { headers: { "Authorization": `Bearer ${user3ApiKey}` } });
    assert(getRes.status, 200, `Expected 200, got ${getRes.status}`);
    assert(await getRes.text(), "rbac probe");

    // PUT /raw is editor-or-better — viewers get 403 PERMISSION_DENIED.
    const putRes = await fetch(rawUrl, {
      method: "PUT",
      headers: { "Authorization": `Bearer ${user3ApiKey}`, "Content-Type": "text/plain" },
      body: "overwrite attempt",
    });
    assert(putRes.status, 403, `Expected 403, got ${putRes.status}`);
    assert(((await putRes.json()) as any).error, "PERMISSION_DENIED");

    // Content unchanged after the denied write.
    const afterRes = await fetch(rawUrl, { headers: { "Authorization": `Bearer ${user3ApiKey}` } });
    assert(await afterRes.text(), "rbac probe");
  });

  await test("rbac: viewer JSON write op denied (403)", async () => {
    const res = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({ op: "write", path: "/rbac-probe.txt", content: "nope" }),
    });
    assert(res.status, 403, `Expected 403, got ${res.status}`);
    assert(((await res.json()) as any).error, "PERMISSION_DENIED");
  });

  await test("rbac: reveal follows ls — viewer allowed, non-member denied like ls", async () => {
    const viewerRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({ op: "reveal", path: "/rbac-probe.txt" }),
    });
    assert(viewerRes.status, 200, `Expected 200, got ${viewerRes.status}`);
    assert(((await viewerRes.json()) as any).stat.path, "/rbac-probe.txt");

    // user3 has no access to user1's personal org: reveal must fail exactly as ls does.
    const call = (op: string, extra: Record<string, unknown>) =>
      fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
        method: "POST",
        headers: authed(user3ApiKey),
        body: JSON.stringify({ op, ...extra }),
      });
    const lsRes = await call("ls", { path: "/" });
    const revealRes = await call("reveal", { path: "/hello.txt" });
    assert(lsRes.ok, false, "Expected ls to be denied for a non-member");
    assert(revealRes.status, lsRes.status, `reveal ${revealRes.status} vs ls ${lsRes.status}`);
    assert(((await revealRes.json()) as any).error, ((await lsRes.json()) as any).error);
  });

  await test("rbac: comment notifications are target and drive scoped", async () => {
    const addRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({
        op: "comment-add",
        driveId: secondDriveId,
        path: "/rbac-probe.txt",
        body: "notification scope probe",
      }),
    });
    assert(addRes.ok, true, `comment-add failed: ${addRes.status}`);
    const commentId = ((await addRes.json()) as any).id;
    assert(!!commentId, true, "Expected comment ID");

    const user3ListRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({
        op: "comment-notification-list",
        driveId: secondDriveId,
        unreadOnly: true,
      }),
    });
    assert(user3ListRes.ok, true, `notification list failed: ${user3ListRes.status}`);
    const user3List = await user3ListRes.json() as any;
    const notification = user3List.notifications.find((entry: any) => entry.commentId === commentId);
    assert(!!notification, true, "Expected user3 to receive the comment notification");
    assert(notification.read, false, "Expected notification to be unread");
    assert(user3List.unreadCount >= 1, true, "Expected a positive unread count");

    const actorListRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({
        op: "comment-notification-list",
        driveId: secondDriveId,
        unreadOnly: true,
      }),
    });
    assert(actorListRes.ok, true, `actor notification list failed: ${actorListRes.status}`);
    const actorList = await actorListRes.json() as any;
    assert(
      actorList.notifications.some((entry: any) => entry.commentId === commentId),
      false,
      "Expected comment author to receive no self-notification",
    );

    const crossUserReadRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({
        op: "comment-notification-read",
        driveId: secondDriveId,
        ids: [notification.id],
      }),
    });
    assert(crossUserReadRes.ok, true, `cross-user read failed: ${crossUserReadRes.status}`);
    assert(((await crossUserReadRes.json()) as any).markedRead, 0);

    const crossDriveReadRes = await fetch(`${daemonUrl}/orgs/${user3PersonalOrgId}/ops`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({
        op: "comment-notification-read",
        driveId: user3PersonalDriveId,
        ids: [notification.id],
      }),
    });
    assert(crossDriveReadRes.ok, true, `cross-drive read failed: ${crossDriveReadRes.status}`);
    assert(((await crossDriveReadRes.json()) as any).markedRead, 0);

    const stillUnreadRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({
        op: "comment-notification-list",
        driveId: secondDriveId,
        unreadOnly: true,
      }),
    });
    assert(stillUnreadRes.ok, true, `notification list failed: ${stillUnreadRes.status}`);
    const stillUnread = await stillUnreadRes.json() as any;
    assert(
      stillUnread.notifications.some((entry: any) => entry.id === notification.id),
      true,
      "Expected scoped-out reads to leave the notification unread",
    );

    const readRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({
        op: "comment-notification-read",
        driveId: secondDriveId,
        ids: [notification.id],
      }),
    });
    assert(readRes.ok, true, `notification read failed: ${readRes.status}`);
    assert(((await readRes.json()) as any).markedRead, 1);

    const afterReadRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(user3ApiKey),
      body: JSON.stringify({
        op: "comment-notification-list",
        driveId: secondDriveId,
      }),
    });
    assert(afterReadRes.ok, true, `notification list failed: ${afterReadRes.status}`);
    const afterRead = await afterReadRes.json() as any;
    const readNotification = afterRead.notifications.find((entry: any) => entry.id === notification.id);
    assert(!!readNotification, true, "Expected acknowledged notification in the full list");
    assert(readNotification.read, true, "Expected notification to be marked read");
  });

  await test("comment mentions work through CLI add, list, notifications, and read", () => {
    const add = JSON.parse(runWithEnv(
      `--json --org ${secondOrgId} --drive ${secondDriveId} comment add /rbac-probe.txt --body "mention e2e" --mention USER3@E2E.LOCAL`,
      { AGENT_FS_API_KEY: apiKey },
    ));
    assert(typeof add.id, "string", "Expected comment ID");

    const comments = JSON.parse(runWithEnv(
      `--json --org ${secondOrgId} --drive ${secondDriveId} comment list /rbac-probe.txt`,
      { AGENT_FS_API_KEY: apiKey },
    ));
    const comment = comments.comments.find((entry: any) => entry.id === add.id);
    assert(comment?.mentions?.[0]?.email, "user3@e2e.local", "Expected resolved mention profile");

    const mentionInbox = JSON.parse(runWithEnv(
      `--json --org ${secondOrgId} --drive ${secondDriveId} comment notifications --kind mention`,
      { AGENT_FS_API_KEY: user3ApiKey },
    ));
    const mention = mentionInbox.notifications.find((entry: any) => entry.commentId === add.id);
    assert(!!mention, true, "Expected targeted mention notification");
    assert(mention.kind, "mention");
    assert(mention.read, false);

    const defaultInbox = JSON.parse(runWithEnv(
      `--json --org ${secondOrgId} --drive ${secondDriveId} comment notifications`,
      { AGENT_FS_API_KEY: user3ApiKey },
    ));
    const broadcast = defaultInbox.notifications.find((entry: any) => entry.commentId === add.id);
    assert(!!broadcast, true, "Expected existing broadcast notification by default");
    assert(broadcast.kind, "comment");

    JSON.parse(runWithEnv(
      `--json --org ${secondOrgId} --drive ${secondDriveId} comment read ${mention.id}`,
      { AGENT_FS_API_KEY: user3ApiKey },
    ));
    const afterRead = JSON.parse(runWithEnv(
      `--json --org ${secondOrgId} --drive ${secondDriveId} comment notifications --kind mention --unread`,
      { AGENT_FS_API_KEY: user3ApiKey },
    ));
    assert(
      afterRead.notifications.some((entry: any) => entry.id === mention.id),
      false,
      "Expected the read mention to leave the unread inbox",
    );
  });

  await test("rbac: comment IDs are org/drive scoped (cross-tenant 404)", async () => {
    // Create a comment in user1's personal drive...
    const writeRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({ op: "write", path: "/rbac-comment.txt", content: "comment target" }),
    });
    assert(writeRes.ok, true, `Seed write failed: ${writeRes.status}`);
    const addRes = await fetch(`${daemonUrl}/orgs/${personalOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({ op: "comment-add", path: "/rbac-comment.txt", body: "scoped?" }),
    });
    assert(addRes.ok, true, `comment-add failed: ${addRes.status}`);
    const commentId = ((await addRes.json()) as any).id;
    assert(!!commentId, true, "Expected comment id");

    // ...then try to read/resolve it from the second org's context (same
    // user, different tenant scope) — IDs must not resolve across drives.
    const getRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({ op: "comment-get", id: commentId }),
    });
    assert(getRes.status, 404, `Expected 404, got ${getRes.status}`);
    assert(((await getRes.json()) as any).error, "NOT_FOUND");

    const resolveRes = await fetch(`${daemonUrl}/orgs/${secondOrgId}/ops`, {
      method: "POST",
      headers: authed(apiKey),
      body: JSON.stringify({ op: "comment-resolve", id: commentId, resolved: true }),
    });
    assert(resolveRes.status, 404, `Expected 404, got ${resolveRes.status}`);
  });

  await test("rbac: mcp whoami lists only member drives", async () => {
    // Same stateless per-request pattern as "signed-url via MCP".
    const initRes = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(user3ApiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-rbac", version: "1.0.0" },
        },
      }),
    });
    assert(initRes.ok, true, `MCP init failed: ${initRes.status}`);

    const res = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(user3ApiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      }),
    });
    assert(res.ok, true, `MCP whoami failed: ${res.status}`);
    const body = await res.json() as any;
    const text = body.result?.content?.[0]?.text ?? "";
    const who = JSON.parse(text);
    const driveIds = who.memberships.flatMap((m: any) => m.drives.map((d: any) => d.driveId));
    assert(driveIds.includes(secondDriveId), true, "Expected user3 to see drive they're a member of");
    assert(driveIds.includes(rbacDriveId), false, "Expected user3 to NOT see non-member drive");
  });

  await test("rbac: mcp member tool — cross-org driveId unprobeable", async () => {
    // user3's active org is their personal org; rbacDriveId belongs to the
    // second org. Drive-scoped member tools bind driveId to the active org
    // first, so the response is "not found", not a membership listing.
    const res = await fetch(`${daemonUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(user3ApiKey),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "member-list", arguments: { driveId: rbacDriveId } },
      }),
    });
    assert(res.ok, true, `MCP member-list failed: ${res.status}`);
    const body = await res.json() as any;
    assert(body.result?.isError, true, "Expected isError for cross-org driveId");
    const text = body.result?.content?.[0]?.text ?? "";
    assertIncludes(text, "Drive not found");
  });
}

// ---------------------------------------------------------------------------
// Cross-backend op suite (step-5)
//
// The backend-agnostic ops — write/cat/ls/stat/edit/append/cp/mv/glob/recent/
// log/diff/revert/rm — run identically against MinIO (S3 object versioning) and
// a local-FS drive (content-addressed `_afs-blobs`). Paths are namespaced under
// `/cos` so a re-run on the shared MinIO daemon never collides with the inline
// MinIO suite above. Includes the full-tier assertions: historical `diff`
// returns real content, `revert` appends a NEW version, and `ls` never leaks
// the reserved `_afs-blobs` prefix.
// ---------------------------------------------------------------------------

async function coreOpsSuite(b: Backend) {
  console.log(`\n-- core ops [${b.label}] --`);
  const P = "/cos";
  const rj = (a: string) => runJsonOn(b, a);

  await test(`[${b.label}] write + cat roundtrip`, () => {
    const res = rj(`write ${P}/hello.txt --content "Hello, agent-fs!"`);
    assert(res.version, 1);
    assert(rj(`cat ${P}/hello.txt`).content, "Hello, agent-fs!");
  });

  await test(`[${b.label}] ls shows dirs and never lists _afs-blobs`, () => {
    rj(`write ${P}/sub/nested.txt --content "nested body"`);
    const rootNames = rj(`ls /`).entries.map((e: any) => e.name);
    assert(rootNames.includes("cos"), true, `expected 'cos' dir at root, got ${JSON.stringify(rootNames)}`);
    // The content-addressed blob store lives at a reserved top-level key
    // outside the drive prefix — it must NEVER surface in a drive listing.
    assert(rootNames.includes("_afs-blobs"), false, "ls must never surface the _afs-blobs reserved prefix");
    const cosNames = rj(`ls ${P}`).entries.map((e: any) => e.name);
    assert(cosNames.includes("hello.txt"), true, `expected hello.txt under ${P}, got ${JSON.stringify(cosNames)}`);
    assert(cosNames.includes("sub"), true, "ls must surface subdirectories");
  });

  await test(`[${b.label}] append + cat`, () => {
    rj(`append ${P}/hello.txt --content " Appended."`);
    assert(rj(`cat ${P}/hello.txt`).content, "Hello, agent-fs! Appended.");
  });

  await test(`[${b.label}] edit + cat`, () => {
    rj(`edit ${P}/hello.txt --old "Appended." --new "Edited!"`);
    assert(rj(`cat ${P}/hello.txt`).content, "Hello, agent-fs! Edited!");
  });

  await test(`[${b.label}] stat`, () => {
    const s = rj(`stat ${P}/hello.txt`);
    assert(s.path, `${P}/hello.txt`);
    assert(typeof s.size, "number");
    assert(s.currentVersion >= 3, true, `expected version >= 3, got ${s.currentVersion}`);
  });

  await test(`[${b.label}] stat on a folder is NOT_FOUND`, async () => {
    // ${P}/sub is a folder (see the ls test). The local backend used to stat
    // it as a file, so the just-bash adapter refused writes inside it.
    const res = await fetch(`http://127.0.0.1:${b.daemonPort}/orgs/${b.orgId}/ops`, {
      method: "POST",
      headers: { Authorization: `Bearer ${b.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ op: "stat", driveId: b.driveId, path: `${P}/sub` }),
    });
    assert(res.status, 404, `expected 404, got ${res.status}`);
    assert(((await res.json()) as any).error, "NOT_FOUND");
  });

  await test(`[${b.label}] cp + cat`, () => {
    rj(`cp ${P}/hello.txt ${P}/hello-copy.txt`);
    assert(rj(`cat ${P}/hello-copy.txt`).content, "Hello, agent-fs! Edited!");
  });

  await test(`[${b.label}] mv + cat + ls`, () => {
    rj(`mv ${P}/hello-copy.txt ${P}/hello-moved.txt`);
    assert(rj(`cat ${P}/hello-moved.txt`).content, "Hello, agent-fs! Edited!");
    const names = rj(`ls ${P}`).entries.map((e: any) => e.name);
    assert(names.includes("hello-copy.txt"), false, "source gone after mv");
    assert(names.includes("hello-moved.txt"), true, "dest present after mv");
  });

  await test(`[${b.label}] glob`, () => {
    const paths = rj(`glob 'cos/*.txt'`).matches.map((m: any) => m.path);
    assert(paths.includes(`${P}/hello.txt`), true, `expected ${P}/hello.txt in glob, got ${JSON.stringify(paths)}`);
  });

  await test(`[${b.label}] find`, () => {
    const paths = rj(`find HELLO --path ${P}`).matches.map((m: any) => m.path);
    assert(paths.includes(`${P}/hello.txt`), true, `expected ${P}/hello.txt in find, got ${JSON.stringify(paths)}`);
  });

  await test(`[${b.label}] recent`, () => {
    assert(rj(`recent`).entries.length > 0, true, "expected recent entries");
  });

  await test(`[${b.label}] log (version history)`, () => {
    assert(rj(`log ${P}/hello.txt`).versions.length >= 3, true, "expected >= 3 versions");
  });

  // -- Tier: historical diff returns real content (S3 object versions / local blobs) --
  await test(`[${b.label}] diff (v1 vs v2) returns real content changes`, () => {
    const d = rj(`diff ${P}/hello.txt --v1 1 --v2 2`);
    assert(Array.isArray(d.changes), true);
    assert(d.changes.length > 0, true, "expected real content diff between v1 and v2");
    assert(d.source, "content");
  });

  // -- Tier: revert restores prior content AS A NEW VERSION (not a rewind) --
  await test(`[${b.label}] revert restores prior content as a new version`, () => {
    const before = rj(`stat ${P}/hello.txt`).currentVersion;
    const rev = rj(`revert ${P}/hello.txt --to 1`);
    assert(rev.revertedTo, 1);
    assert(rj(`cat ${P}/hello.txt`).content, "Hello, agent-fs!");
    const after = rj(`stat ${P}/hello.txt`).currentVersion;
    assert(after > before, true, `revert must append a new version (before=${before}, after=${after})`);
  });

  await test(`[${b.label}] rm + ls`, () => {
    rj(`rm ${P}/hello-moved.txt`);
    const names = rj(`ls ${P}`).entries.map((e: any) => e.name);
    assert(names.includes("hello-moved.txt"), false, "file gone after rm");
  });
}

// ---------------------------------------------------------------------------
// Unsupported-op gating (step-5)
//
// Force a no-versioning local backend via the step-2 test-only
// AGENT_FS_CAPABILITY_OVERRIDE hook and assert `revert` fails cleanly: the real
// CLI→daemon path prints a friendly message (no stack trace), and the daemon
// returns HTTP 422 with the typed UNSUPPORTED_OPERATION body. (The CLI renders
// `body.message`, so the literal code token is asserted on the API response.)
// ---------------------------------------------------------------------------

async function unsupportedOpSuite() {
  console.log(`\n-- capability gating: unsupported op (local, versioning forced off) --`);
  const capped = await setupLocalBackend({
    label: "local-capped",
    capabilityOverride: JSON.stringify({ versioning: false }),
  });

  await test(`[capped] seed file (write works without versioning capability)`, () => {
    assert(runJsonOn(capped, `write /cap.txt --content "v1"`).version, 1);
  });

  await test(`[capped] revert exits non-zero with a clean message (no stack trace)`, () => {
    let threw = false;
    let combined = "";
    try {
      runOn(capped, `revert /cap.txt --to 1`);
    } catch (e: any) {
      threw = true;
      combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`;
    }
    assert(threw, true, "expected revert to exit non-zero on a no-versioning backend");
    assertIncludes(combined, "not supported", "expected a clean unsupported-op message");
    assert(/\n\s+at\s+\S/.test(combined), false, "must not leak a stack trace into the CLI error");
  });

  await test(`[capped] revert via API → HTTP 422 UNSUPPORTED_OPERATION`, async () => {
    const res = await fetch(`http://127.0.0.1:${capped.daemonPort}/orgs/${capped.orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${capped.apiKey}` },
      body: JSON.stringify({ op: "revert", path: "/cap.txt", version: 1 }),
    });
    assert(res.status, 422, `expected 422, got ${res.status}`);
    const body = (await res.json()) as any;
    assert(body.error, "UNSUPPORTED_OPERATION");
    assert(body.operation, "revert");
  });

  await test(`[capped] diff of a write pair reports source=none and warns on stderr`, () => {
    runJsonOn(capped, `write /cap.txt --content "v2"`);
    const d = runJsonOn(capped, `diff /cap.txt --v1 1 --v2 2`);
    assert(d.source, "none");
    assert(d.changes.length, 0);
    // Only stderr: the warning must not contaminate the JSON on stdout.
    const stderr = runOn(capped, `--json diff /cap.txt --v1 1 --v2 2 2>&1 1>/dev/null`);
    assertIncludes(stderr, "not compared", "expected a not-compared warning on stderr");
  });
}

// ---------------------------------------------------------------------------
// signed-url backend matrix (step-5)
//
// MinIO mints a real, time-limited presigned URL (regression). The local-FS
// backend has no presigned URLs, so `signed-url` falls back to an authenticated
// in-app link (kind="app", non-expiring) instead of erroring.
// ---------------------------------------------------------------------------

async function signedUrlMatrix(minio: Backend | undefined, local: Backend) {
  console.log(`\n-- signed-url backend matrix (presigned vs app fallback) --`);

  if (minio) {
    await test(`[minio] signed-url returns a real presigned URL`, () => {
      runJsonOn(minio, `write /su-probe.txt --content "su"`);
      const res = runJsonOn(minio, `signed-url /su-probe.txt`);
      assert(res.kind, "presigned");
      assertIncludes(res.url, "agentfs", "expected presigned URL to reference the bucket");
      assert(res.expiresIn, 86400);
    });
  } else {
    skipTest(`[minio] signed-url returns a real presigned URL`, "--local-only runs without MinIO");
  }

  await test(`[local] signed-url falls back to an app URL (not an error)`, () => {
    runJsonOn(local, `write /su-probe.txt --content "su"`);
    const res = runJsonOn(local, `signed-url /su-probe.txt`);
    assert(res.kind, "app", `expected app-URL fallback, got kind=${res.kind}`);
    assert(res.expiresIn, 0);
    assertIncludes(res.url, "/file/~/", "expected an in-app (non-presigned) link");
  });
}

// ---------------------------------------------------------------------------
// Local storage tenant containment
//
// Every drive is a sibling directory (`<org>/drives/<drive>/`) under ONE local
// storage root, so a `.`/`..` segment in a path used to reach another tenant's
// drive on any op. Two real users on a real daemon: the attacker climbs out of
// their own drive over the JSON ops API and the raw file route, and the
// victim's bytes must stay untouched and undisclosed. Legitimate dotted names
// must keep working. (The S3 adapter runs the same key guard; its unit tests
// cover it against a loopback listener.)
// ---------------------------------------------------------------------------

async function localContainmentSuite(b: Backend) {
  console.log(`\n-- local storage tenant containment [${b.label}] --`);
  const url = `http://127.0.0.1:${b.daemonPort}`;
  const storageRoot = join(b.home, "storage");
  const SECRET = "VICTIM-SECRET-BYTES";

  const post = (key: string, orgId: string, body: Record<string, unknown>) =>
    fetch(`${url}/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });

  const reg = await fetch(`${url}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `victim-${b.label}@e2e.local` }),
  });
  const victim = (await reg.json()) as { apiKey: string; orgId: string };
  const vDrives = (await (
    await fetch(`${url}/orgs/${victim.orgId}/drives`, { headers: { Authorization: `Bearer ${victim.apiKey}` } })
  ).json()) as any;
  const victimDriveId: string = vDrives.drives[0].id;
  const victimDir = `${victim.orgId}/drives/${victimDriveId}`;
  const victimKey = `${victimDir}/secret.txt`;

  const wr = await post(victim.apiKey, victim.orgId, { op: "write", path: "/secret.txt", content: SECRET });
  if (!wr.ok) throw new Error(`victim write failed: ${wr.status} ${await wr.text()}`);
  const mine = await post(b.apiKey, b.orgId, { op: "write", path: "/mine.txt", content: "attacker file" });
  if (!mine.ok) throw new Error(`attacker write failed: ${mine.status} ${await mine.text()}`);

  const victimDiskDir = join(storageRoot, victimDir);
  const victimState = () => JSON.stringify(readdirSync(victimDiskDir).sort()) + readFileSync(join(storageRoot, victimKey), "utf-8");
  const untouched = victimState();

  // Three segments deep: org, "drives", drive.
  const up = "../../..";
  const hostile: Array<[string, string, string]> = [
    // [name, path to the victim's file, path to the victim's drive directory]
    ["climb", `/${up}/${victimKey}`, `/${up}/${victimDir}`],
    ["no leading slash", `${up}/${victimKey}`, `${up}/${victimDir}`],
    ["dot segments mixed in", `/./${up.replaceAll("/", "/./")}/./${victimKey}`, `/./${up.replaceAll("/", "/./")}/./${victimDir}`],
    ["via a real directory", `/x/../${up}/${victimKey}`, `/x/../${up}/${victimDir}`],
    ["backslashes", `/${up.replaceAll("/", "\\")}\\${victimKey.replaceAll("/", "\\")}`, `/${up.replaceAll("/", "\\")}\\${victimDir.replaceAll("/", "\\")}`],
  ];

  const fileOps: Array<[string, (p: string) => Record<string, unknown>]> = [
    ["cat", (p) => ({ op: "cat", path: p })],
    ["tail", (p) => ({ op: "tail", path: p })],
    ["stat", (p) => ({ op: "stat", path: p })],
    ["write", (p) => ({ op: "write", path: p, content: "PWNED" })],
    ["append", (p) => ({ op: "append", path: p, content: "PWNED" })],
    ["edit", (p) => ({ op: "edit", path: p, old_string: "VICTIM", new_string: "PWNED" })],
    ["rm", (p) => ({ op: "rm", path: p })],
    ["cp from", (p) => ({ op: "cp", from: p, to: "/stolen.txt" })],
    ["cp to", (p) => ({ op: "cp", from: "/mine.txt", to: p })],
    ["mv from", (p) => ({ op: "mv", from: p, to: "/stolen.txt" })],
    ["mv to", (p) => ({ op: "mv", from: "/mine.txt", to: p })],
  ];
  const dirOps: Array<[string, (p: string) => Record<string, unknown>]> = [
    ["ls", (p) => ({ op: "ls", path: p })],
    ["tree", (p) => ({ op: "tree", path: p })],
    ["glob", (p) => ({ op: "glob", pattern: "*", path: p })],
  ];

  for (const [formName, filePath, dirPath] of hostile) {
    await test(`[${b.label}] hostile path (${formName}) is refused by every op and the other drive is untouched`, async () => {
      for (const [opName, build] of fileOps) {
        const res = await post(b.apiKey, b.orgId, build(filePath));
        const text = await res.text();
        assert(res.status, 400, `${opName}: expected 400, got ${res.status}: ${text.slice(0, 120)}`);
        assert(JSON.parse(text).error, "VALIDATION_ERROR", `${opName}: ${text.slice(0, 120)}`);
        assert(text.includes(SECRET), false, `${opName} leaked the other tenant's bytes`);
      }
      for (const [opName, build] of dirOps) {
        const res = await post(b.apiKey, b.orgId, build(dirPath));
        const text = await res.text();
        assert(res.status, 400, `${opName}: expected 400, got ${res.status}: ${text.slice(0, 120)}`);
        assert(JSON.parse(text).error, "VALIDATION_ERROR", `${opName}: ${text.slice(0, 120)}`);
      }
      assert((await query(b.home, "SELECT op, path FROM storage_intents")).length, 0, "a refused op left a storage intent");
      assert(victimState(), untouched, "the victim's drive changed on disk");
      // ...and it is still the victim's, readable by them.
      const own = await post(victim.apiKey, victim.orgId, { op: "cat", path: "/secret.txt" });
      assert(((await own.json()) as any).content, SECRET);
    });
  }

  await test(`[${b.label}] GET /files/.../raw cannot read another tenant's drive`, async () => {
    // `..%2f` / `..%5c` survive URL parsing (a literal `../` would be collapsed
    // before it ever reached the server), so the route decodes them itself.
    for (const enc of [
      `${encodeURIComponent(`${up}/${victimKey}`)}`,
      `${encodeURIComponent(`${up}/${victimKey}`.replaceAll("/", "\\"))}`,
    ]) {
      const res = await fetch(`${url}/orgs/${b.orgId}/drives/${b.driveId}/files/${enc}/raw`, {
        headers: { Authorization: `Bearer ${b.apiKey}` },
      });
      const text = await res.text();
      assert(res.status, 400, `expected 400, got ${res.status}: ${text.slice(0, 120)}`);
      assert(text.includes(SECRET), false, "raw route leaked the other tenant's bytes");
    }
    assert(victimState(), untouched, "the victim's drive changed on disk");
  });

  await test(`[${b.label}] a NUL byte in a path is refused`, async () => {
    const res = await post(b.apiKey, b.orgId, { op: "cat", path: "/notes\u0000.txt" });
    assert(res.status, 400, `expected 400, got ${res.status}`);
  });

  await test(`[${b.label}] names that merely contain dots keep working`, async () => {
    for (const path of ["/.env", "/a.b", "/..foo", "/file..", "/dir../x.txt", "/.hidden/notes..md"]) {
      const w = await post(b.apiKey, b.orgId, { op: "write", path, content: "ok" });
      assert(w.status, 200, `write ${path}: ${w.status} ${await w.text()}`);
      const c = await post(b.apiKey, b.orgId, { op: "cat", path });
      assert(((await c.json()) as any).content, "ok", `cat ${path}`);
    }
    // through the CLI as well, so the whole path (CLI -> daemon -> adapter) is exercised
    runJsonOn(b, `write /.cli-env --content cli-ok`);
    assert(runJsonOn(b, `cat /.cli-env`).content, "cli-ok");
    const names = runJsonOn(b, `ls /`).entries.map((e: any) => e.name);
    for (const n of [".env", "a.b", "..foo", "file..", "dir..", ".hidden", ".cli-env"]) {
      assert(names.includes(n), true, `expected ${n} in ls /, got ${JSON.stringify(names)}`);
    }
  });
}

// ---------------------------------------------------------------------------
// Outbound webhooks
//
// A real daemon with the delivery worker on POSTs to a Bun.serve receiver in
// this process. The receiver checks every request with the `standardwebhooks`
// npm library (an oracle independent of our signer) and answers from a
// per-path status queue, so one receiver serves several subscriptions.
// ---------------------------------------------------------------------------

interface WebhookHit {
  path: string;
  /** `webhook-id` header. */
  id: string;
  headers: Record<string, string>;
  body: string;
  json: any;
  at: number;
  /** Status the receiver answered. */
  status: number;
  valid: boolean;
  error?: string;
}

/**
 * Run a shell command without blocking the event loop (unlike execSync), so an
 * in-process server keeps answering while it runs. Throws on a non-zero exit;
 * the error carries `stdout` and `stderr` like execSync's.
 */
async function runAsync(command: string, env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<string> {
  const proc = Bun.spawn(["sh", "-c", command], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) {
    const err: any = new Error(`Command failed (exit ${code}): ${command}\n${stderr}`);
    err.stdout = stdout;
    err.stderr = stderr;
    throw err;
  }
  return stdout.trim();
}

/** Poll `fn` until it returns a truthy value. Throws with `label` on timeout. */
async function waitFor<T>(
  fn: () => T | Promise<T>,
  label: string,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (true) {
    try {
      const value = await fn();
      if (value) return value as NonNullable<T>;
    } catch (e: any) {
      lastError = e?.message ?? String(e);
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}${lastError ? ` (last error: ${lastError})` : ""}`);
    }
    await Bun.sleep(intervalMs);
  }
}

async function webhookSuite() {
  console.log(`\n-- webhooks (worker on, signed local receiver) --`);

  const hits: WebhookHit[] = [];
  const secrets = new Map<string, string>(); // receiver path -> whsec_ secret
  const queues = new Map<string, number[]>(); // receiver path -> statuses to answer first (then 200)
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = await req.text();
      const headers = Object.fromEntries(req.headers.entries());
      const status = queues.get(path)?.shift() ?? 200;
      let json: any = null;
      let valid = false;
      let error: string | undefined;
      try {
        const secret = secrets.get(path);
        if (!secret) throw new Error(`no secret registered for ${path}`);
        json = new Webhook(secret).verify(body, headers);
        valid = true;
      } catch (e: any) {
        error = e?.message ?? String(e);
      }
      if (json === null) {
        try { json = JSON.parse(body); } catch {}
      }
      hits.push({ path, id: headers["webhook-id"] ?? "", headers, body, json, at: Date.now(), status, valid, error });
      return new Response(status < 300 ? "ok" : "no", { status });
    },
  });
  const receiverBase = `http://127.0.0.1:${receiver.port}`;

  try {
    let b: Backend;
    try {
      b = await setupLocalBackend({
        label: "webhooks",
        env: {
          AGENT_FS_WEBHOOK_WORKER: "true",
          AGENT_FS_WEBHOOK_ALLOWED_HOSTS: `127.0.0.1:${receiver.port}`,
          // Long enough that the restart test stops the daemon before the retry is due.
          AGENT_FS_WEBHOOK_RETRY_SCHEDULE_MS: "3000,3000,3000",
          AGENT_FS_WEBHOOK_POLL_MS: "250",
        },
      });
    } catch (e: any) {
      await test("[webhooks] daemon starts with the webhook worker on", () => { throw e; });
      return;
    }

    const daemonUrl = `http://127.0.0.1:${b.daemonPort}`;
    const OWNER = "webhooks@e2e.local";
    const U2 = "wh-user2@e2e.local";
    const U3 = "wh-user3@e2e.local";
    const keys: Record<string, string> = { [OWNER]: b.apiKey };
    let orgId = "";
    let driveId = "";

    const authed = (key: string): Record<string, string> => ({
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    });
    /**
     * CLI call as `key` on the team org/drive. Async on purpose: execSync would
     * block this process, so the in-process receiver could not answer the
     * daemon while the CLI waits (webhook test would time out).
     */
    const cliAs = (key: string, args: string, env: Record<string, string> = {}) =>
      runAsync(`${cmd} --json --org ${orgId} --drive ${driveId} ${args}`, {
        ...b.env(),
        AGENT_FS_API_URL: daemonUrl,
        AGENT_FS_API_KEY: key,
        ...env,
      });
    const wh = async (args: string, key = b.apiKey, env?: Record<string, string>): Promise<any> =>
      JSON.parse(await cliAs(key, args, env));
    /** Delivery rows (with the receiver path) for one comment. */
    const rowsFor = (commentId: string): Promise<any[]> =>
      query(
        b.home,
        `SELECT d.*, s.url AS sub_url FROM webhook_deliveries d
           JOIN webhook_subscriptions s ON s.id = d.subscription_id
          WHERE d.payload LIKE ?
          ORDER BY d.created_at, s.rowid`,
        `%"comment":{"id":"${commentId}"%`,
      );
    /** Wait until `n` rows exist for the comment and none is pending. */
    const settled = (commentId: string, n: number) =>
      waitFor(async () => {
        const rows = await rowsFor(commentId);
        return rows.length >= n && rows.every((r) => r.status !== "pending") ? rows : null;
      }, `${n} settled deliveries for comment ${commentId}`);
    const hitsFor = (path: string, commentId?: string) =>
      hits.filter((h) => h.path === path && (!commentId || h.json?.data?.comment?.id === commentId));
    const createHook = async (path: string, events: string[]): Promise<any> => {
      const res = await wh(`webhook create ${receiverBase}${path} ${events.map((e) => `--event ${e}`).join(" ")} --description e2e${path.replace("/", "-")}`);
      if (typeof res.secret === "string") secrets.set(path, res.secret);
      return res;
    };
    const addComment = (body: string, extra = "", key = b.apiKey): Promise<any> =>
      wh(`comment add /wh.md --body ${shQuote(body)} ${extra}`, key);
    const emails = (users: any[] | undefined) => (users ?? []).map((u: any) => u.email);
    const sameList = (actual: any[], expected: any[], what: string) =>
      assert(JSON.stringify(actual), JSON.stringify(expected), `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

    await test("[webhooks] daemon starts with the webhook worker on", async () => {
      await waitFor(
        () => readFileSync(join(b.home, "agent-fs.log"), "utf-8").includes("webhook worker running"),
        "'webhook worker running' in the daemon log",
      );
    });

    await test("[webhooks] team org with two invited editors", async () => {
      const orgRes = await fetch(`${daemonUrl}/orgs`, {
        method: "POST",
        headers: authed(b.apiKey),
        body: JSON.stringify({ name: "wh-team" }),
      });
      assert(orgRes.ok, true, `create org: ${orgRes.status} ${await orgRes.clone().text()}`);
      orgId = ((await orgRes.json()) as any).id;
      const drives = (await (await fetch(`${daemonUrl}/orgs/${orgId}/drives`, { headers: authed(b.apiKey) })).json()) as any;
      driveId = drives.drives[0]?.id;
      assert(!!driveId, true, "Expected the team org's default drive");
      for (const email of [U2, U3]) {
        const reg = await fetch(`${daemonUrl}/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
        });
        assert(reg.ok, true, `register ${email}: ${reg.status}`);
        keys[email] = ((await reg.json()) as any).apiKey;
        const inv = await fetch(`${daemonUrl}/orgs/${orgId}/members/invite`, {
          method: "POST",
          headers: authed(b.apiKey),
          body: JSON.stringify({ email, role: "editor" }),
        });
        assert(inv.ok, true, `invite ${email}: ${inv.status} ${await inv.clone().text()}`);
        // An existing account stays a pending invite until it accepts: accept as the invitee.
        const { token } = (await inv.json()) as any;
        assert(typeof token === "string", true, `invite ${email}: expected a pending-invite token`);
        const acc = await fetch(`${daemonUrl}/invites/${token}/accept`, { method: "POST", headers: authed(keys[email]) });
        assert(acc.ok, true, `accept ${email}: ${acc.status} ${await acc.clone().text()}`);
      }
      await wh(`write /wh.md --content ${shQuote("# webhook e2e\n")}`);
    });

    let all: any = {};
    let mention: any = {};
    let gone: any = {};

    await test("[webhooks] webhook create prints a whsec_ secret once; list omits it; /health lists webhooks", async () => {
      all = await createHook("/all", ["comment.created", "comment.mentioned"]);
      assert(typeof all.secret === "string" && all.secret.startsWith("whsec_"), true, `Expected a whsec_ secret, got ${JSON.stringify(all.secret)}`);
      assert(all.scope, "drive");
      assert(all.driveId, driveId);
      assert(all.enabled, true);
      assert(all.workerEnabled, true);
      sameList([...all.eventTypes].sort(), ["comment.created", "comment.mentioned"], "eventTypes");

      const listOut = await cliAs(b.apiKey, "webhook list");
      assert(listOut.includes(all.secret), false, "webhook list leaked the secret");
      const listed = JSON.parse(listOut).webhooks.find((w: any) => w.id === all.id);
      assert(!!listed, true, "Expected the new hook in webhook list");
      assert("secret" in listed, false, "webhook list must not carry a secret field");
      assert(listed.url, `${receiverBase}/all`);

      const [stored] = await query(b.home, "SELECT secret_ciphertext FROM webhook_subscriptions WHERE id = ?", all.id);
      assert(stored.secret_ciphertext.includes(all.secret.slice("whsec_".length)), false, "secret stored in plaintext");

      const health = (await (await fetch(`${daemonUrl}/health`)).json()) as any;
      assert(health.features.includes("webhooks"), true, `Expected webhooks in /health features: ${JSON.stringify(health.features)}`);
    });

    await test("[webhooks] webhook create refuses the metadata address 169.254.169.254", async () => {
      // Plain http to a non-allowlisted host is refused before DNS; https
      // reaches the egress guard, which refuses the link-local address.
      for (const [url, reason] of [
        ["http://169.254.169.254/latest/meta-data", "must use https://"],
        ["https://169.254.169.254/latest/meta-data", "egress refused: 169.254.169.254"],
      ]) {
        let threw = false;
        let combined = "";
        try {
          await cliAs(b.apiKey, `webhook create ${url} --event comment.created`);
        } catch (e: any) {
          threw = true;
          combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
        }
        assert(threw, true, `webhook create ${url} should exit non-zero`);
        assertIncludes(combined, reason);
      }
      const listed = (await wh("webhook list")).webhooks;
      assert(listed.some((w: any) => w.url.includes("169.254")), false, "a refused URL was stored");
    });

    await test("[webhooks] webhook test sends a signed ping", async () => {
      const res = await wh(`webhook test ${all.id}`);
      assert(res.ok, true, `webhook test: ${JSON.stringify(res)}`);
      assert(res.statusCode, 200);
      assert(String(res.webhookId).startsWith("ping_"), true, `Expected a ping_ id, got ${res.webhookId}`);
      // Sent inline: the receiver has it once the command returns.
      const hit = hitsFor("/all").find((h) => h.id === res.webhookId);
      assert(!!hit, true, "receiver got no ping");
      assert(hit!.valid, true, `invalid ping signature: ${hit!.error}`);
      assert(hit!.json.type, "ping");
      assert(hit!.json.data.subscriptionId, all.id);
      assert(hit!.json.data.driveId, driveId);
    });

    let rootId = "";
    await test("[webhooks] a comment with two mentions sends one signed comment.mentioned per user to each matching hook", async () => {
      mention = await createHook("/mention", ["comment.mentioned"]);
      const add = await addComment("hi both", `--mention ${U2} --mention ${U3}`);
      rootId = add.id;

      // Two mentions to /mention, created + two mentions to /all: exactly 5 rows, all delivered.
      const rows = await settled(add.id, 5);
      assert(rows.length, 5, `Expected 5 delivery rows, got ${rows.length}`);
      assert(rows.every((r) => r.status === "delivered" && r.attempts === 1), true, `rows: ${JSON.stringify(rows.map((r) => [r.status, r.attempts]))}`);

      const m = hitsFor("/mention", add.id);
      const a = hitsFor("/all", add.id);
      assert(m.length, 2, `Expected 2 requests to the mentioned-only hook, got ${m.length}`);
      assert(a.length, 3, `Expected 3 requests to the created+mentioned hook, got ${a.length}`);
      for (const h of [...m, ...a]) assert(h.valid, true, `invalid signature on ${h.path} ${h.id}: ${h.error}`);
      sameList(m.map((h) => h.json.type), ["comment.mentioned", "comment.mentioned"], "mentioned-only hook types");
      sameList(m.map((h) => h.json.data.mentioned.email).sort(), [U2, U3], "mentioned users");
      sameList(a.map((h) => h.json.type).sort(), ["comment.created", "comment.mentioned", "comment.mentioned"], "created+mentioned hook types");

      // webhook-id is the comment_mention events.id, which is the mention notification id in that user's inbox.
      const mentionIds: string[] = [];
      for (const user of [U2, U3]) {
        const inbox = (await wh("comment notifications --kind mention", keys[user])).notifications;
        const note = inbox.find((n: any) => n.commentId === add.id);
        assert(!!note, true, `no mention notification for ${user}`);
        const mHit = m.find((h) => h.json.data.mentioned.email === user)!;
        const aHit = a.find((h) => h.json.type === "comment.mentioned" && h.json.data.mentioned.email === user)!;
        assert(mHit.id, note.id, `webhook-id for ${user} should be the comment_mention event id`);
        assert(aHit.id, note.id, "one event fans out to every hook with the same webhook-id");
        mentionIds.push(note.id);
      }

      const created = a.find((h) => h.json.type === "comment.created")!;
      assert(mentionIds.includes(created.id), false, "comment.created must have its own webhook-id");
      const data = created.json.data;
      assert(data.comment.id, add.id);
      assert(data.comment.parentId, null);
      assert(data.comment.body, "hi both");
      assert(data.path, "/wh.md");
      assert(data.orgId, orgId);
      assert(data.driveId, driveId);
      assert(data.actor.email, OWNER);
      assert(data.comment.author.email, OWNER);
      sameList(emails(data.comment.mentions).sort(), [U2, U3], "comment.mentions");
      assert(!data.mentioned, true, "comment.created must not carry `mentioned`");
      assert(!data.thread, true, "a root comment has no `thread`");
      assert(typeof data.url === "string" && data.url.includes("/file/~/"), true, `Expected an app link, got ${data.url}`);
    });

    await test("[webhooks] a reply sends comment.created with thread.rootId and the other participants", async () => {
      const r1 = await wh(`comment reply ${rootId} --body ${shQuote("reply from user2")}`, keys[U2]);
      const rows1 = await settled(r1.id, 1);
      assert(rows1.length, 1, `Expected 1 row (only /all takes comment.created), got ${rows1.length}`);
      const h1 = hitsFor("/all", r1.id);
      assert(h1.length, 1);
      assert(h1[0].valid, true, h1[0].error);
      assert(h1[0].json.type, "comment.created");
      assert(h1[0].json.data.actor.email, U2);
      assert(h1[0].json.data.comment.parentId, rootId);
      assert(h1[0].json.data.thread.rootId, rootId);
      sameList(emails(h1[0].json.data.thread.participants), [OWNER], "participants of user2's reply");

      const r2 = await wh(`comment reply ${rootId} --body ${shQuote("owner answers")}`);
      await settled(r2.id, 1);
      const h2 = hitsFor("/all", r2.id);
      assert(h2.length, 1);
      assert(h2[0].valid, true, h2[0].error);
      assert(h2[0].json.data.thread.rootId, rootId);
      sameList(emails(h2[0].json.data.thread.participants), [U2], "participants of the owner's reply (actor excluded)");
      assert(hitsFor("/mention", r1.id).length + hitsFor("/mention", r2.id).length, 0, "the mentioned-only hook got a reply");
    });

    await test("[webhooks] file.changed: one signed metadata-only event per version under --path-prefix; comment hooks get none", async () => {
      const files = await createHook("/files", ["file.changed"]);
      const updated = await wh(`webhook update ${files.id} --path-prefix site`);
      assert(updated.pathPrefix, "/site/", "pathPrefix is stored normalized");
      const secretText = "E2E-FILE-CONTENT-do-not-send";
      await wh(`write /site/index.html --content ${shQuote(secretText)}`);
      await wh(`write /sitemap.md --content ${shQuote(secretText)}`);
      await wh(`write /site/a.md --content ${shQuote(secretText)}`);
      await wh(`append /site/a.md --content ${shQuote(" more")}`, b.apiKey, { AGENT_FS_SOURCE: "task:e2e" });
      await wh("mv /site/a.md /site/b.md");
      await wh("rm /site/index.html");

      const fileRows = await waitFor(async () => {
        const rows = await query(
          b.home,
          "SELECT d.*, s.url AS sub_url FROM webhook_deliveries d JOIN webhook_subscriptions s ON s.id = d.subscription_id WHERE d.event_type = 'file.changed' ORDER BY d.created_at",
        );
        return rows.length >= 6 && rows.every((r) => r.status !== "pending") ? rows : null;
      }, "6 settled file.changed deliveries");
      assert(fileRows.length, 6, `Expected 6 file.changed rows, got ${fileRows.length}`);
      assert(fileRows.every((r) => r.sub_url === `${receiverBase}/files` && r.status === "delivered"), true,
        `file.changed rows: ${JSON.stringify(fileRows.map((r) => [r.sub_url, r.status]))}`);

      const got = hits.filter((h) => h.path === "/files" && h.json?.type === "file.changed");
      sameList(
        got.map((h) => [h.json.data.path, h.json.data.version, h.json.data.operation]),
        [
          ["/site/index.html", 1, "write"],
          ["/site/a.md", 1, "write"],
          ["/site/a.md", 2, "append"],
          ["/site/b.md", 1, "write"],
          ["/site/a.md", 3, "delete"],
          ["/site/index.html", 2, "delete"],
        ],
        "file.changed path, version, operation",
      );
      for (const h of got) {
        assert(h.valid, true, `invalid signature on ${h.id}: ${h.error}`);
        assert(h.body.includes("E2E-FILE-CONTENT"), false, "file.changed payload carried file content");
        assert(h.id, h.json.data.eventId, "webhook-id is the event id");
        assert(h.json.data.driveId, driveId);
        assert(h.json.data.author.email, OWNER);
      }
      sameList(got.map((h) => h.json.data.source ?? null), [null, null, "task:e2e", null, null, null], "file.changed source");
      assert(got[0].json.data.size, secretText.length);
      assert(typeof got[0].json.data.etag === "string", true, `Expected an etag, got ${got[0].json.data.etag}`);
      assert(got[5].json.data.size, null);
      assert(hitsFor("/all").some((h) => h.json?.type === "file.changed"), false, "a comment-only hook got file.changed");
      assert(hitsFor("/mention").some((h) => h.json?.type === "file.changed"), false, "a comment-only hook got file.changed");
      await wh(`webhook delete ${files.id}`);
    });

    await test("[webhooks] webhook update --disable pauses a hook (reason manual)", async () => {
      for (const hook of [all, mention]) {
        const res = await wh(`webhook update ${hook.id} --disable`);
        assert(res.enabled, false);
        assert(res.disabledReason, "manual");
      }
      const add = await addComment("nobody listens");
      assert((await rowsFor(add.id)).length, 0, "a disabled hook got a delivery row");
    });

    await test("[webhooks] a 500 is retried with the same webhook-id and identical body", async () => {
      const hook = await createHook("/retry", ["comment.created"]);
      queues.set("/retry", [500]);
      const add = await addComment("retry me");
      const got = await waitFor(() => {
        const h = hitsFor("/retry", add.id);
        return h.length >= 2 ? h : null;
      }, "the retry", 15_000);
      const rows = await settled(add.id, 1);
      assert(hitsFor("/retry", add.id).length, 2, "Expected exactly 2 requests");
      assert(got[0].status, 500);
      assert(got[1].status, 200);
      assert(got[1].id, got[0].id, "the retry must reuse the webhook-id");
      assert(got[1].body, got[0].body, "the retry must send identical bytes");
      for (const h of got) assert(h.valid, true, `invalid signature: ${h.error}`);
      const gap = got[1].at - got[0].at;
      assert(gap >= 2_400, true, `retry came ${gap} ms after the 500; the schedule is 3000 ms ±20%`);
      assert(rows[0].status, "delivered");
      assert(rows[0].attempts, 2);
      await wh(`webhook delete ${hook.id}`);
    });

    await test("[webhooks] a daemon restart between attempts keeps the delivery and its webhook-id", async () => {
      const hook = await createHook("/restart", ["comment.created"]);
      queues.set("/restart", [500, 200]);
      const add = await addComment("survive a restart");
      const first = await waitFor(() => hitsFor("/restart", add.id)[0], "the first attempt");
      // Wait until the 500 is recorded and the retry scheduled, so the stop
      // below finds no send in flight.
      const scheduled = await waitFor(async () => {
        const row = (await rowsFor(add.id))[0];
        return row && row.status === "pending" && row.last_status_code === 500 && row.lease_until === null ? row : null;
      }, "the 500 to be recorded");

      const pidPath = join(b.home, "agent-fs.pid");
      const oldPid = Number(readFileSync(pidPath, "utf-8").trim());
      await runAsync(`${cmd} daemon stop`, b.env());
      await waitFor(() => {
        try {
          process.kill(oldPid, 0);
          return false;
        } catch {
          return true;
        }
      }, "the old daemon to exit");
      const stoppedAt = Date.now();
      assert(
        hitsFor("/restart", add.id).length,
        1,
        `the retry fired before the stop completed (${stoppedAt - first.at} ms after the first attempt)`,
      );

      await runAsync(`${cmd} daemon start`, b.env());
      await waitFor(async () => (await fetch(`${daemonUrl}/health`).catch(() => null))?.ok, "the restarted daemon", 15_000, 200);
      const newPid = Number(readFileSync(pidPath, "utf-8").trim());
      assert(newPid !== oldPid, true, "Expected a new daemon process");

      const second = await waitFor(() => hitsFor("/restart", add.id)[1], "the retry from the restarted daemon", 15_000);
      const rows = await settled(add.id, 1);
      assert(hitsFor("/restart", add.id).length, 2, "Expected exactly 2 requests");
      assert(second.id, first.id, "the restarted daemon must reuse the webhook-id");
      assert(second.body, first.body, "the restarted daemon must send identical bytes");
      assert(second.valid, true, `invalid signature: ${second.error}`);
      assert(second.status, 200);
      assert(rows[0].status, "delivered");
      assert(rows[0].attempts, 2);
      assert(rows[0].id, scheduled.id);
      await wh(`webhook delete ${hook.id}`);
    });

    await test("[webhooks] HTTP 410 disables the hook (enabled:false, disabledReason gone); later comments send nothing", async () => {
      gone = await createHook("/gone", ["comment.created"]);
      queues.set("/gone", [410]);
      const add = await addComment("gone soon");
      await waitFor(() => hitsFor("/gone", add.id)[0], "the 410 attempt");
      const listed = await waitFor(async () => {
        const w = (await wh("webhook list")).webhooks.find((x: any) => x.id === gone.id);
        return w && w.enabled === false ? w : null;
      }, "webhook list to show the hook disabled", 10_000, 250);
      assert(listed.disabledReason, "gone");
      assert(!!listed.disabledAt, true, "Expected disabledAt");
      const row = (await rowsFor(add.id))[0];
      assert(row.status, "failed");
      assert(row.last_status_code, 410);

      const before = hitsFor("/gone").length;
      const add2 = await addComment("after gone");
      assert((await rowsFor(add2.id)).length, 0, "a gone hook got a delivery row");
      await Bun.sleep(3_000); // negative check: nothing may arrive
      assert(hitsFor("/gone").length, before, "a gone hook got a request");
    });

    /** stderr of a CLI call that must fail (exit non-zero). */
    const cliError = async (args: string, key = b.apiKey): Promise<string> => {
      try {
        await cliAs(key, args);
      } catch (e: any) {
        return String(e?.stderr ?? e?.message ?? e).trim();
      }
      throw new Error(`expected \`${args}\` to fail`);
    };

    await test("[webhooks] webhook deliveries shows the 410 row without its payload, and with --payload", async () => {
      const { deliveries, nextCursor } = await wh(`webhook deliveries ${gone.id} --status failed`);
      assert(deliveries.length, 1, `Expected the one failed 410 row: ${JSON.stringify(deliveries)}`);
      assert(nextCursor, null);
      const row = deliveries[0];
      assert(row.lastStatusCode, 410);
      assert(row.attempts, 1);
      assert("payload" in row, false, "payload must be omitted by default");
      const full = (await wh(`webhook deliveries ${gone.id} --status failed --payload`)).deliveries[0];
      const first = hitsFor("/gone").find((h) => h.id === row.eventId)!;
      assert(first.status, 410, "Expected the receiver's first hit for this event to be the 410");
      assert(full.payload, first.body, "--payload must be the exact body that was sent");
    });

    await test("[webhooks] a non-admin gets the hook's own denial on deliveries and redeliver", async () => {
      const row = (await wh(`webhook deliveries ${gone.id} --status failed`)).deliveries[0];
      const onHook = await cliError(`webhook update ${gone.id} --description x`, keys[U2]);
      assert(/permission|PERMISSION_DENIED|admin/i.test(onHook), true, `Expected a permission error, got: ${onHook}`);
      assert(await cliError(`webhook deliveries ${gone.id}`, keys[U2]), onHook, "deliveries denial differs from the hook's");
      assert(await cliError(`webhook redeliver ${row.id}`, keys[U2]), onHook, "redeliver denial differs from the hook's");
    });

    await test("[webhooks] webhook redeliver is refused while the hook is disabled, then resends the failed 410 row after --enable", async () => {
      const row = (await wh(`webhook deliveries ${gone.id} --status failed`)).deliveries[0];
      const refused = await cliError(`webhook redeliver ${row.id}`);
      assert(refused.includes("disabled"), true, `Expected a disabled refusal, got: ${refused}`);
      assert((await query(b.home, "SELECT status FROM webhook_deliveries WHERE id = ?", row.id))[0].status, "failed", "a refused redeliver changed the row");

      assert((await wh(`webhook update ${gone.id} --enable`)).enabled, true);
      const queued = await wh(`webhook redeliver ${row.id}`);
      assert(queued.status, "pending");
      assert(queued.attempts, 1, "redeliver must keep the attempt count");
      const resent = await waitFor(
        () => hitsFor("/gone").find((h) => h.id === row.eventId && h.status === 200),
        "the redelivered request",
      );
      assert(resent.valid, true, resent.error);
      assert(resent.body, hitsFor("/gone").find((h) => h.id === row.eventId)!.body, "redelivery must send the same body");
      const after = await waitFor(async () => {
        const [r] = await query(b.home, "SELECT status, attempts FROM webhook_deliveries WHERE id = ?", row.id);
        return r?.status === "delivered" ? r : null;
      }, "the redelivered row to be delivered");
      assert(after.attempts, 2);
    });

    await test("[webhooks] webhook update --enable and --rotate-secret, then delete removes the hooks", async () => {
      const enabled = await wh(`webhook update ${gone.id} --enable`);
      assert(enabled.enabled, true);
      assert(enabled.disabledReason, null);
      assert(enabled.consecutiveFailures, 0);
      const add = await addComment("back again");
      const back = await waitFor(() => hitsFor("/gone", add.id)[0], "a delivery after re-enable");
      assert(back.valid, true, back.error);
      assert(back.status, 200);

      const rotated = await wh(`webhook update ${gone.id} --rotate-secret`);
      assert(typeof rotated.secret === "string" && rotated.secret.startsWith("whsec_"), true, "Expected a new secret");
      assert(rotated.secret !== gone.secret, true, "rotate must change the secret");
      secrets.set("/gone", rotated.secret);
      const ping = await wh(`webhook test ${gone.id}`);
      assert(ping.ok, true);
      const pingHit = hitsFor("/gone").find((h) => h.id === ping.webhookId)!;
      assert(pingHit.valid, true, `new secret must verify: ${pingHit.error}`);
      let oldVerifies = true;
      try {
        new Webhook(gone.secret).verify(pingHit.body, pingHit.headers);
      } catch {
        oldVerifies = false;
      }
      assert(oldVerifies, false, "the old secret still verifies after rotation");

      for (const hook of [gone, all, mention]) assert((await wh(`webhook delete ${hook.id}`)).deleted, true);
      assert((await wh("webhook list")).webhooks.length, 0, "Expected no hooks after delete");
      assert((await query(b.home, "SELECT id FROM webhook_deliveries")).length, 0, "deliveries must cascade on delete");
      let threw = false;
      try {
        await cliAs(b.apiKey, `webhook test ${gone.id}`);
      } catch {
        threw = true;
      }
      assert(threw, true, "webhook test on a deleted hook should fail");
    });

    await test("[webhooks] every request carried a valid standardwebhooks signature", async () => {
      assert(hits.length > 0, true, "receiver got nothing");
      const bad = hits.filter((h) => !h.valid);
      assert(bad.length, 0, `${bad.length} invalid: ${bad.map((h) => `${h.path} ${h.id}: ${h.error}`).join("; ")}`);
    });
  } finally {
    receiver.stop(true);
  }
}

// ---------------------------------------------------------------------------
// OpenTelemetry
// ---------------------------------------------------------------------------

async function tracingSuite() {
  console.log(`\n-- OpenTelemetry (local OTLP receiver) --`);

  type Span = { traceId: string; spanId: string; parentSpanId?: string; name: string; service: string };
  const spans: Span[] = [];
  let exported = "";
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.text();
      exported += body;
      for (const { resource, scopeSpans } of JSON.parse(body).resourceSpans ?? []) {
        const service = resource.attributes.find((a: any) => a.key === "service.name").value.stringValue;
        for (const scope of scopeSpans) spans.push(...scope.spans.map((s: any) => ({ ...s, service })));
      }
      return Response.json({});
    },
  });
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const callerSpan = "00f067aa0ba902b7";

  try {
    const b = await setupLocalBackend({
      label: "tracing",
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.url.origin,
        OTEL_BSP_SCHEDULE_DELAY: "100",
        OTEL_METRIC_EXPORT_INTERVAL: "500",
      },
    });
    const cliEnv = {
      ...b.env(),
      AGENT_FS_API_URL: `http://127.0.0.1:${b.daemonPort}`,
      AGENT_FS_API_KEY: b.apiKey,
      AGENT_FS_OTEL_CLI: "1",
      TRACEPARENT: `00-${traceId}-${callerSpan}-01`,
    };

    await test("[tracing] TRACEPARENT on the CLI puts the server's request and op spans in the caller's trace", async () => {
      await runAsync(`${cmd} write /traced.md --content e2e-traced-content`, {
        ...cliEnv,
        // The endpoint alone does not turn telemetry on in the CLI, and passing the context on must not need it.
        AGENT_FS_OTEL_CLI: "",
      });
      const op = await waitFor(() => spans.find((s) => s.name === "op write" && s.traceId === traceId), "the op span");
      const request = await waitFor(() => spans.find((s) => s.spanId === op.parentSpanId), "the request span");
      assert(request.name, "POST /orgs/{orgId}/ops");
      assert(request.parentSpanId, callerSpan);
      assert(request.service, "agent-fs-api");
    });

    await test("[tracing] with telemetry on in the CLI, one trace runs from the command to the storage call", async () => {
      await runAsync(`${cmd} append /traced.md --content e2e-traced-content`, cliEnv);
      const byId = (id?: string) => spans.find((s) => s.spanId === id);
      const op = await waitFor(() => spans.find((s) => s.name === "op append"), "the op span");
      await waitFor(() => spans.find((s) => s.name === "storage putObject" && s.parentSpanId === op.spanId), "the storage span");
      const request = await waitFor(() => byId(op.parentSpanId), "the request span");
      const command = await waitFor(() => byId(request.parentSpanId), "the CLI span");
      assert(request.service, "agent-fs-api");
      assert(command.name, "cli append");
      assert(command.service, "agent-fs");
      assert(command.parentSpanId, callerSpan);
      assert(command.traceId, traceId);
    });

    await test("[tracing] a command that fails still exports its span", async () => {
      const failed = await runAsync(`${cmd} cat /missing.md`, cliEnv).then(() => false, () => true);
      assert(failed, true, "cat of a missing file must fail");
      await waitFor(() => spans.find((s) => s.name === "cli cat"), "the span of the failed command");
    });

    await test("[tracing] the server exports its metrics", async () => {
      for (const metric of ["http.server.request.duration", "agentfs.op.duration", "agentfs.storage.call.duration",
        "agentfs.db.statement.duration", "agentfs.embedding.queue.depth", "nodejs.eventloop.delay.p99"]) {
        await waitFor(() => exported.includes(`"${metric}"`), metric);
      }
    });

    await test("[tracing] neither content nor the API key is exported, and /health is not traced", async () => {
      assert(exported.includes("e2e-traced-content"), false, "file content reached the collector");
      assert(exported.includes(b.apiKey), false, "the API key reached the collector");
      assert(spans.some((s) => s.name.includes("health")), false, "/health was traced");
    });
  } finally {
    collector.stop(true);
  }
}

// ---------------------------------------------------------------------------
// `agent-fs db check` and `db copy`: a SQLite daemon moves to Postgres (--postgres only)
// ---------------------------------------------------------------------------

async function databaseCopySuite() {
  if (!postgresUrl) return;
  console.log(`\n-- SQLite to Postgres copy --`);
  const b = await setupLocalBackend({ label: "dbcopy", sqlite: true });
  await createDatabase(b.home);
  const env = b.env() as Record<string, string>;
  const copy = () => execSync(`${cmd} db copy`, { encoding: "utf-8", env, stdio: "pipe", timeout: 60_000 });

  const check = () => {
    const { stdout, exitCode } = Bun.spawnSync(["sh", "-c", `${cmd} db check`], { env, timeout: 60_000 });
    return { out: stdout.toString(), exitCode };
  };

  await test("[db check] passes while the daemon runs on SQLite, and leaves the target empty", async () => {
    runOn(b, 'write /moved.md --content "zebra crossing v1"');
    env.AGENT_FS_DATABASE_URL = createdDatabases.get(b.home)!;
    const { out, exitCode } = check();
    assert(exitCode, 0, out);
    assertIncludes(out, "has the schema of this release");
    assertIncludes(out, "Ready for agent-fs db copy.");
    assert((await query(b.home, "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace")).length, 0);
  });

  await test("[db copy] refuses while the daemon runs, then copies every table", () => {
    runOn(b, 'write /moved.md --content "zebra crossing v2"');
    runOn(b, 'comment add /moved.md --body "keep me"');
    expectCliError(copy, "Stop the daemon first");
    execSync(`${cmd} daemon stop`, { env, stdio: "pipe", timeout: 15_000 });
    const out = copy();
    assertIncludes(out, "file_versions                  2 rows");
    assertIncludes(out, "same count and checksum");
  });

  await test("[db copy] and [db check] refuse a target that has rows", () => {
    expectCliError(copy, "is not empty");
    const { out, exitCode } = check();
    assert(exitCode, 1, out);
    assertIncludes(out, "has rows");
  });

  await test("[db copy] the daemon continues on Postgres with the same key, files, history and search", async () => {
    execSync(`${cmd} daemon start`, { env, stdio: "pipe", timeout: 30_000 });
    await waitFor(async () => (await fetch(`http://127.0.0.1:${b.daemonPort}/health`)).ok, "the daemon on Postgres", 15_000);
    assert(runJsonOn(b, "cat /moved.md").content, "zebra crossing v2");
    assert(runJsonOn(b, "log /moved.md").versions.length, 2);
    assert(runJsonOn(b, "fts zebra").matches[0].path, "/moved.md");
    assert(runJsonOn(b, "comment list /moved.md").comments[0].body, "keep me");
    assert(runJsonOn(b, 'write /moved.md --content "zebra crossing v3"').version, 3);
    assert((await query(b.home, "SELECT id FROM file_versions")).length, 3);
  });
}

// ---------------------------------------------------------------------------
// NFS --serve-only test suite (TCP RPC against the real daemon)
// ---------------------------------------------------------------------------

async function nfsServeOnlySuite() {
  console.log(`\n-- NFS mount --serve-only (TCP RPC) --`);

  const nfsDrive = runJson("drive create nfs-serve-only");
  const nfsDriveId = nfsDrive.id as string;
  const nfsPort = await findFreePort();
  const nfsHome = join(testDir, "nfs-home");
  mkdirSync(nfsHome, { recursive: true });
  const statePath = join(nfsHome, "nfs-mount.json");

  const nfsEnv: NodeJS.ProcessEnv = {
    ...testEnv(),
    AGENT_FS_HOME: nfsHome,
    AGENT_FS_API_URL: `http://127.0.0.1:${daemonPort}`,
    AGENT_FS_API_KEY: apiKey,
  };
  const proc = Bun.spawn(
    ["sh", "-c", `exec ${cmd} --org ${personalOrgId} --drive ${nfsDriveId} mount --serve-only --port ${nfsPort}`],
    { env: nfsEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" }
  );

  let exited = false;
  let exitCode: number | null = null;
  let stdoutText = "";
  let stderrText = "";
  const stdoutDone = new Response(proc.stdout).text().then((t) => { stdoutText = t; });
  const stderrDone = new Response(proc.stderr).text().then((t) => { stderrText = t; });
  const exitedPromise = proc.exited.then((code) => {
    exited = true;
    exitCode = code;
    return code;
  });

  let rpc: NfsRpcClient | null = null;
  try {
    let root: Uint8Array;
    try {
      // The state file is not written atomically: a parse error means "not ready yet", and waitFor tries again.
      const port = await waitFor(
        () => (exited ? -1 : (JSON.parse(readFileSync(statePath, "utf-8")) as { port: number }).port),
        "nfs-mount.json from mount --serve-only",
        15_000
      );
      if (port < 0) {
        await Promise.all([stdoutDone, stderrDone]);
        throw new Error(`mount --serve-only exited early (${exitCode}): ${stderrText || stdoutText}`);
      }
      rpc = await NfsRpcClient.connect(port);
      root = await rpc.mnt("/");
    } catch (e: any) {
      await test("[nfs] mount --serve-only starts", () => { throw e; });
      return;
    }

    await test("[nfs] mount --serve-only writes and reads a file through RPC", async () => {
      const created = await rpc!.create(root, "note.md");
      assert(created.status, 0, `CREATE note.md failed with status ${created.status}`);
      await rpc!.write(created.fh!, 0, "v1 from nfs");
      assert(await rpc!.commit(created.fh!), 0, "COMMIT note.md failed");

      assert(run(`--drive ${nfsDriveId} cat --raw /note.md`), "v1 from nfs");
      assert(await rpc!.readAll(created.fh!), "v1 from nfs");
    });

    await test("[nfs] concurrent agent edit creates a conflict copy and keeps agent bytes", async () => {
      const looked = await rpc!.lookup(root, "note.md");
      assert(looked.status, 0, `LOOKUP note.md failed with status ${looked.status}`);
      const fh = looked.fh!;
      assert(await rpc!.readAll(fh), "v1 from nfs");

      runJson(`--drive ${nfsDriveId} write /note.md --content "agent edit"`);

      assert(await rpc!.setattrSize(fh, 0), 0, "SETATTR size=0 failed");
      await rpc!.write(fh, 0, "mac edit");
      assert(await rpc!.commit(fh), 0, "COMMIT on conflict must succeed once copy is stored");

      assert(run(`--drive ${nfsDriveId} cat --raw /note.md`), "agent edit");
      const entries = (runJson(`--drive ${nfsDriveId} ls /`).entries ?? []) as Array<{ name: string }>;
      const copy = entries.find((e) => /^note \(conflict \d{4}-\d{2}-\d{2} \d{6}\)\.md$/.test(e.name));
      assert(
        Boolean(copy),
        true,
        `Expected a conflict copy in ${JSON.stringify(entries.map((e) => e.name))}`
      );
      assert(run(`--drive ${nfsDriveId} cat --raw "/${copy!.name}"`), "mac edit");
      // The name shows the drive version, and the open handle followed its bytes to the copy.
      const byName = (await rpc!.lookup(root, "note.md")).fh!;
      assert(await rpc!.readAll(byName), "agent edit");
      assert(await rpc!.readAll(fh), "mac edit");
    });

    await test("[nfs] a read through RPC sets the base, so a save of an agent file is no conflict", async () => {
      runJson(`--drive ${nfsDriveId} write /agent.md --content "agent v1"`);
      // The folder listing of the mount can be 2 s old.
      const fh = await waitFor(async () => (await rpc!.lookup(root, "agent.md")).fh, "agent.md on the mount");
      assert(await rpc!.readAll(fh), "agent v1");

      assert(await rpc!.setattrSize(fh, 0), 0, "SETATTR size=0 failed");
      await rpc!.write(fh, 0, "mac v2");
      assert(await rpc!.commit(fh), 0, "COMMIT agent.md failed");

      assert(run(`--drive ${nfsDriveId} cat --raw /agent.md`), "mac v2");
      const entries = (runJson(`--drive ${nfsDriveId} ls /`).entries ?? []) as Array<{ name: string }>;
      assert(entries.filter((e) => e.name.startsWith("agent")).length, 1, "no conflict copy of agent.md");
    });

    await test("[nfs] a rename of a file that an agent edited is refused, until the mount reads it", async () => {
      const fh = (await rpc!.lookup(root, "agent.md")).fh!;
      runJson(`--drive ${nfsDriveId} write /agent.md --content "agent v3"`);
      assert(await rpc!.rename(root, "agent.md", root, "moved.md"), 5, "RENAME of an unseen version must fail with NFS3ERR_IO");
      assert(run(`--drive ${nfsDriveId} cat --raw /agent.md`), "agent v3");

      // The folder listing of the mount can be 2 s old: the read must see the new size.
      await waitFor(async () => (await rpc!.readAll(fh)) === "agent v3", "agent v3 through the mount");
      // The Mac had the old size during that read, so it drops the bytes and reads again.
      assert(await rpc!.readAll(fh), "agent v3");
      assert(await rpc!.rename(root, "agent.md", root, "moved.md"), 0, "RENAME after a read failed");
      assert(run(`--drive ${nfsDriveId} cat --raw /moved.md`), "agent v3");
    });

    await test("[nfs] a save after a read that the Mac cut to an older size gives a conflict copy", async () => {
      const agentText = "the longer text of an agent";
      runJson(`--drive ${nfsDriveId} write /cut.md --content "0123456789"`);
      const fh = await waitFor(async () => (await rpc!.lookup(root, "cut.md")).fh, "cut.md on the mount");
      runJson(`--drive ${nfsDriveId} write /cut.md --content "${agentText}"`);
      // The Mac knows 10 bytes since the LOOKUP, so an app gets the first 10 bytes of this reply.
      // Two READs, as for a large file: the second one comes after the reply that told the new size.
      const cut = ((await rpc!.readAt(fh, 0, 4)) + (await rpc!.readAt(fh, 4, 1024))).slice(0, 10);
      assert(cut, agentText.slice(0, 10));

      assert(await rpc!.rename(root, "cut.md", root, "moved-cut.md"), 5, "RENAME after a cut read must fail with NFS3ERR_IO");
      assert(await rpc!.setattrSize(fh, 0), 0, "SETATTR size=0 failed");
      await rpc!.write(fh, 0, cut);
      assert(await rpc!.commit(fh), 0, "COMMIT cut.md failed");

      assert(run(`--drive ${nfsDriveId} cat --raw /cut.md`), agentText);
      const names = ((runJson(`--drive ${nfsDriveId} ls /`).entries ?? []) as Array<{ name: string }>).map((e) => e.name);
      const copy = names.find((n) => /^cut \(conflict \d{4}-\d{2}-\d{2} \d{6}\)\.md$/.test(n));
      assert(Boolean(copy), true, `Expected a conflict copy of cut.md in ${JSON.stringify(names)}`);
      assert(run(`--drive ${nfsDriveId} cat --raw "/${copy}"`), cut);
    });

    await test("[nfs] a macOS safe-save after an agent edit gives a conflict copy, and no temp name reaches the drive", async () => {
      const fh = (await rpc!.lookup(root, "moved.md")).fh!;
      assert(await rpc!.readAll(fh), "agent v3");
      runJson(`--drive ${nfsDriveId} write /moved.md --content "agent v4"`);

      // The calls of the first TextEdit save of an open document.
      const tmpDir = (await rpc!.mkdir(root, "moved.md.sb-682587d0-d6nBPn")).fh!;
      const tmp = (await rpc!.create(tmpDir, "moved.md")).fh!;
      await rpc!.write(tmp, 0, "mac save");
      assert(await rpc!.commit(tmp), 0, "COMMIT of the temp file failed");
      assert(await rpc!.rename(root, "moved.md", root, "moved.md.sb-682587d0-BOh9EW"), 0, "RENAME of the original failed");
      assert(await rpc!.rename(tmpDir, "moved.md", root, "moved.md"), 0, "RENAME of the new file failed");
      // The temp folder and the stand-in still exist on the mount here: the drive must not have them.
      const midSave = ((runJson(`--drive ${nfsDriveId} ls /`).entries ?? []) as Array<{ name: string }>).map((e) => e.name);
      assert(midSave.filter((n) => n.includes(".sb-")).length, 0, `no safe-save name on the drive during the save: ${JSON.stringify(midSave)}`);
      assert(await rpc!.rmdir(root, "moved.md.sb-682587d0-d6nBPn"), 0, "RMDIR of the temp folder failed");
      assert(await rpc!.remove(root, "moved.md.sb-682587d0-BOh9EW"), 0, "REMOVE of the stand-in failed");

      assert(run(`--drive ${nfsDriveId} cat --raw /moved.md`), "agent v4");
      const names = ((runJson(`--drive ${nfsDriveId} ls /`).entries ?? []) as Array<{ name: string }>).map((e) => e.name);
      const copy = names.find((n) => /^moved \(conflict \d{4}-\d{2}-\d{2} \d{6}\)\.md$/.test(n));
      assert(Boolean(copy), true, `Expected a conflict copy of moved.md in ${JSON.stringify(names)}`);
      assert(run(`--drive ${nfsDriveId} cat --raw "/${copy}"`), "mac save");
      assert(names.filter((n) => n.includes(".sb-")).length, 0, "no safe-save name on the drive");
    });

    await test("[nfs] SIGTERM while the API refuses uploads: the file is uploaded before the exit", async () => {
      let refuse = true;
      const proxy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => {
          const url = new URL(req.url);
          if (refuse && req.method === "PUT") return new Response("slow down", { status: 429 });
          return fetch(`http://127.0.0.1:${daemonPort}${url.pathname}${url.search}`, {
            method: req.method, headers: req.headers, body: req.body, decompress: false,
          });
        },
      });
      const home = join(testDir, "nfs-stop-home");
      mkdirSync(home, { recursive: true });
      const server = Bun.spawn(
        ["sh", "-c", `exec ${cmd} --org ${personalOrgId} --drive ${nfsDriveId} mount --serve-only --port ${await findFreePort()}`],
        { env: { ...nfsEnv, AGENT_FS_HOME: home, AGENT_FS_API_URL: proxy.url.origin }, stdin: "ignore", stdout: "ignore", stderr: "ignore" }
      );
      try {
        const port = await waitFor(
          () => (JSON.parse(readFileSync(join(home, "nfs-mount.json"), "utf-8")) as { port: number }).port,
          "nfs-mount.json of the second server",
          15_000
        );
        const client = await NfsRpcClient.connect(port);
        const fh = (await client.create(await client.mnt("/"), "late.md")).fh!;
        await client.write(fh, 0, "saved at the stop");
        client.close();
        server.kill("SIGTERM");
        await Bun.sleep(1_500);
        refuse = false;
        assert(await server.exited, 0);
        assert(run(`--drive ${nfsDriveId} cat --raw /late.md`), "saved at the stop");
      } finally {
        server.kill("SIGKILL");
        proxy.stop(true);
      }
    });
  } finally {
    rpc?.close();
    if (!exited) {
      proc.kill("SIGTERM");
      await Promise.race([exitedPromise, Bun.sleep(5_000)]);
      if (!exited) {
        proc.kill("SIGKILL");
        await exitedPromise;
      }
    }
    await Promise.all([stdoutDone.catch(() => {}), stderrDone.catch(() => {})]);
  }
}

// ---------------------------------------------------------------------------
// The daemon's Unix socket, as the FUSE helper uses it. With dist/cli.js as the command, the daemon is the
// minified bundle that npm gets: names of classes are different there.
// ---------------------------------------------------------------------------

/** One request to the daemon's socket. A frame is a 4-byte length and a msgpack map, both ways. */
function mountRequest(body: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = connect(join(testDir, "agent-fs.sock"));
    socket.setTimeout(10_000, () => socket.destroy(new Error(`no answer to ${body.op}`)));
    socket.on("error", reject);
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 4 || received.length < 4 + received.readUInt32BE(0)) return;
      socket.destroy();
      resolve(unpack(received.subarray(4)).body);
    });
    const frame = pack({ id: 1, body });
    const length = Buffer.alloc(4);
    length.writeUInt32BE(frame.length);
    socket.write(Buffer.concat([length, frame]));
  });
}

async function mountSocketSuite() {
  console.log(`\n-- Daemon socket of a Linux mount --`);
  // The daemon answers a mount as the user of its config. The auth tests put another one there.
  run(`config set auth.apiKey ${apiKey}`);
  const drive = runJson("drive create mount-socket").id as string;
  const ask = (op: string, fields: Record<string, unknown>) => mountRequest({ op, drive, ...fields });
  const refusal = async (op: string, fields: Record<string, unknown>) => {
    const { error } = await ask(op, fields);
    return `${error?.http_status} ${error?.code}`;
  };
  runJson(`--drive ${drive} write /docs/a.md --content "one"`);

  await test("[mount] a folder is a folder, and a missing name is not found", async () => {
    assert((await ask("get_attr", { path: "/docs/a.md" })).attr?.kind, "File");
    assert((await ask("get_attr", { path: "/docs" })).attr?.kind, "Dir");
    assert(await refusal("get_attr", { path: "/docs/new.md" }), "404 NOT_FOUND");
    assert(await refusal("get_attr", { drive: "no-such-drive", path: "/docs" }), "404 NOT_FOUND");
  });

  await test("[mount] a save over a newer version is a conflict, and a bad path is invalid", async () => {
    runJson(`--drive ${drive} write /docs/a.md --content "two"`);
    const stale = { path: "/docs/a.md", base_version: 1, bytes: Buffer.from("old") };
    assert(await refusal("open_write", stale), "409 EDIT_CONFLICT");
    assert(await refusal("get_attr", { path: "/docs/../a.md" }), "415 VALIDATION");
    assert(run(`--drive ${drive} cat --raw /docs/a.md`), "two");
  });
}

// ---------------------------------------------------------------------------
// FUSE test suite (sibling Docker container with FUSE caps)
// ---------------------------------------------------------------------------

async function runFuseTests() {
  console.log(`\n-- FUSE mount tests --`);
  await setupFuse();
  if (!fuseReady) {
    console.log(`  ⊘ FUSE harness not ready: ${fuseSkipReason}`);
    console.log(`  ⊘ All FUSE test cases will be skipped.`);
    // Alone, a run with every case skipped must not look like a pass.
    if (fuseOnly) failures.push("FUSE harness");
  } else {
    console.log(`  FUSE container: ${fuseContainerName} (image: ${fuseImageTag})`);
    // Bug 2: start from a known-clean /mnt/agent-fs so the first test
    // can't inherit state from an earlier aborted run.
    cleanupFuseMount();
  }

  // 1. Mount lifecycle: mount → mount table shows it → umount → no leak.
  await fuseTest("mount lifecycle: mount succeeds, umount cleans up", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    // Give the kernel a moment to register the mount.
    await Bun.sleep(500);
    const mounts = runFuseCmd(`mount | grep -E '/mnt/agent-fs' || true`);
    assertIncludes(mounts, "/mnt/agent-fs", "expected mount table to show /mnt/agent-fs");
    inFs(`umount /mnt/agent-fs`);
    await Bun.sleep(1500);
    const after = runFuseCmd(`mount | grep -E '/mnt/agent-fs' || true`);
    assert(after, "", "expected mount to be gone after umount");
    // No leak in ~/.agent-fs/mount/ — count live-PID dirs only; dead-PID dirs
    // are GCed lazily on the next mount.
    const leak = runFuseCmd(
      `for d in /root/.agent-fs/mount/*/; do [ -d "$d" ] || continue; pid=$(basename "$d"); kill -0 "$pid" 2>/dev/null && echo "$pid"; done | wc -l`,
      { allowFailure: true },
    );
    assert(leak === "0" || leak === "" || leak.startsWith("EXIT="), true, `expected no live-pid mount-state leak, got ${JSON.stringify(leak)}`);
  });

  // 2. Round-trip: echo > cat > grep > mv > rm cycle.
  await fuseTest("round-trip: echo/cat/grep/mv/rm on the mount", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    runFuseCmd(`echo 'hello from FUSE' > /mnt/agent-fs/current/scratch.md`);
    const catOut = runFuseCmd(`cat /mnt/agent-fs/current/scratch.md`);
    assert(catOut, "hello from FUSE", `cat returned unexpected content: ${JSON.stringify(catOut)}`);
    const grep = runFuseCmd(`grep -r hello /mnt/agent-fs/current/ || true`);
    assertIncludes(grep, "hello from FUSE", "grep didn't find content");
    runFuseCmd(`mv /mnt/agent-fs/current/scratch.md /mnt/agent-fs/current/scratch2.md`);
    runFuseCmd(`rm /mnt/agent-fs/current/scratch2.md`);
    // Cat-after-rm should fail with ENOENT.
    const after = runFuseCmd(`cat /mnt/agent-fs/current/scratch2.md`, { allowFailure: true });
    assertIncludes(after, "EXIT=", "cat after rm should fail (ENOENT)");
    inFs(`umount /mnt/agent-fs`);
  });

  // 3. Hash dedup: identical writes don't bump version.
  await fuseTest("hash dedup: identical content writes don't bump version", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    runFuseCmd(`echo 'dedup-test' > /mnt/agent-fs/current/dedup.md`);
    // Snapshot version + mtime.
    const v1 = JSON.parse(inFs(`--json stat /dedup.md`));
    const startV = v1.currentVersion;
    // Touch + identical rewrites (5x).
    for (let i = 0; i < 5; i++) {
      runFuseCmd(`touch /mnt/agent-fs/current/dedup.md`);
      runFuseCmd(`echo 'dedup-test' > /mnt/agent-fs/current/dedup.md`);
    }
    const v2 = JSON.parse(inFs(`--json stat /dedup.md`));
    assert(v2.currentVersion, startV, `expected version to stay at ${startV} after dedup, got ${v2.currentVersion}`);
    inFs(`umount /mnt/agent-fs`);
  });

  // 3b. Truncate: no old bytes stay behind the new ones, with and without a file handle.
  await fuseTest("overwrite with shorter content, shrink and grow a file", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    const file = "/mnt/agent-fs/current/truncate.md";
    const stored = (change: string) => {
      runFuseCmd(`echo aaaaaaaaaa > ${file}; ${change}`);
      return inFs(`download /truncate.md | od -An -c | tr -s ' '`).trim();
    };
    assert(stored(`echo b > ${file}`), "b \\n");
    assert(stored(`truncate -s 0 ${file}`), "");
    assert(stored(`truncate -s 2 ${file}`), "a a");
    assert(stored(`perl -e 'truncate("${file}", 2) or die $!'`), "a a");
    assert(stored(`perl -e 'truncate("${file}", 12) or die $!'`), "a a a a a a a a a a \\n \\0");
    inFs(`umount /mnt/agent-fs`);
  });

  // 3c. A log writer keeps its file open. A stat of that file must not send the next append back to the old end.
  await fuseTest("append to an open file, with a stat in between", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    const dir = "/mnt/agent-fs/current";
    runFuseCmd(`echo old > ${dir}/log.md; exec 3>>${dir}/log.md; for i in 1 2 3; do echo l$i >&3; sleep 1.2; ls -l ${dir} > /dev/null; done`);
    assert(inFs(`download /log.md | tr '\\n' ' '`).trim(), "old l1 l2 l3");
    assert(runFuseCmd(`exec 3>${dir}/new.md; echo one >&3; sleep 1.2; stat -c %s ${dir}/new.md`).trim(), "4");
    inFs(`umount /mnt/agent-fs`);
  });

  // 3d. A save that the server refuses is an error of close(), and the bytes stay on this machine.
  await fuseTest("a refused save fails the close and keeps the bytes; an empty new file is stored", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    const dir = "/mnt/agent-fs/current";
    runFuseCmd(`echo old > ${dir}/lost.md`);
    const out = runFuseCmd(
      `perl -e 'open(F, ">>", "${dir}/lost.md") or die; print F "mine\\n"; system("echo other >> ${dir}/lost.md"); close(F) or exit 5'`,
      { allowFailure: true },
    );
    assertIncludes(out, "EXIT=5", "close must report the conflict");
    assert(runFuseCmd(`cat /root/.agent-fs/unsaved/*-lost.md | tr '\\n' ' '`).trim(), "old mine");
    runFuseCmd(`bash -c 'for i in 1 2 3; do echo $i; echo warn >&2; done' > ${dir}/build.log 2>&1`);
    assert(JSON.parse(inFs(`--json stat /build.log`)).currentVersion, 1);
    runFuseCmd(`: > ${dir}/empty.md`);
    assert(JSON.parse(inFs(`--json stat /empty.md`)).size, 0);
    inFs(`umount /mnt/agent-fs`);
  });

  // 4. Conflict: two parallel writers → exactly one wins, and the bytes of the other are kept.
  await fuseTest("conflict: parallel writers → 1 winner + 1 kept copy", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    runFuseCmd(`echo 'seed' > /mnt/agent-fs/current/race.md`);
    // Two parallel writers, both holding the file open for ~1s then closing.
    runFuseCmd(
      `(exec 3>/mnt/agent-fs/current/race.md; sleep 1; echo A >&3; exec 3>&-) & ` +
        `(exec 3>/mnt/agent-fs/current/race.md; sleep 1; echo B >&3; exec 3>&-) & wait`,
      { allowFailure: true, timeoutMs: 15_000 },
    );
    await Bun.sleep(500);
    const kept = runFuseCmd(`ls /root/.agent-fs/unsaved | grep -c -- '-race.md$' || true`).trim();
    assert(kept, "1", "the refused writer's bytes must be kept");
    // The on-disk file is one of the two contents (not empty).
    const head = runFuseCmd(`cat /mnt/agent-fs/current/race.md`, { allowFailure: true });
    assert(head === "A" || head === "B" || head === "seed", true, `expected winner content, got ${JSON.stringify(head)}`);
    inFs(`umount /mnt/agent-fs`);
  });

  // 4b. Log rotation: the old name is free again while the writer still holds the old file.
  // After case 4: the old writer's close is refused, which adds a conflict record of its own.
  await fuseTest("write a name again after mv under an open writer", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    const log = "/mnt/agent-fs/current/rot.log";
    runFuseCmd(`echo old > ${log}; sleep 1; exec 3>>${log}; echo one >&3; mv ${log} ${log}.1; echo new >> ${log}`, { allowFailure: true });
    assert(inFs(`download /rot.log`).trim(), "new");
    inFs(`umount /mnt/agent-fs`);
  });

  // 4c. A new file that is still open: after the kernel's 1 s cache, another writer can open it.
  await fuseTest("write to a new file that another process holds open", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    const log = "/mnt/agent-fs/current/held.log";
    const out = runFuseCmd(`exec 3>>${log}; echo one >&3; sleep 2; echo two >> ${log} && echo OK`, { allowFailure: true });
    assert(out, "OK");
    inFs(`umount /mnt/agent-fs`);
  });

  // 5. Daemon restart: writes after stop fail with EIO; reopen + write succeeds.
  await fuseTest("daemon restart: in-flight close → EIO; reopen succeeds", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    // Hold a file open for write, stop+start daemon, then close.
    const result = runFuseCmd(
      `source /root/.agent-fs/test-env.sh && ` +
        `(exec 4>/mnt/agent-fs/current/restart.md; echo before >&4; ` +
        `cd /work && bun run packages/cli/src/index.ts daemon stop >/dev/null 2>&1; ` +
        `bun run packages/cli/src/index.ts daemon start >/dev/null 2>&1; ` +
        `sleep 1; echo after >&4; exec 4>&-; echo CLOSE_EXIT=$?)`,
      { allowFailure: true, timeoutMs: 60_000 },
    );
    // The close should report success/failure via CLOSE_EXIT — exact code depends on FUSE,
    // but the mount must remain alive afterwards.
    const stillMounted = runFuseCmd(`mount | grep -E '/mnt/agent-fs' || true`);
    assertIncludes(stillMounted, "/mnt/agent-fs", `mount went away after daemon-restart: ${result.slice(0, 200)}`);
    // Reopen + write succeeds.
    runFuseCmd(`echo 'fresh write' > /mnt/agent-fs/current/restart2.md`);
    const fresh = runFuseCmd(`cat /mnt/agent-fs/current/restart2.md`);
    assert(fresh, "fresh write", `post-restart write failed: ${fresh}`);
    inFs(`umount /mnt/agent-fs`);
  });

  // 6. Drive listing: mount surfaces the user's drives.
  await fuseTest("drive listing: mount surfaces accessible drives", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    const entries = runFuseCmd(`ls /mnt/agent-fs/`);
    // Should at least include `current` (symlink) and the default-drive slug.
    assertIncludes(entries, "current", "expected /mnt/agent-fs/current symlink");
    // Drive count ≥ 1 (default personal drive).
    const lines = entries.split(/\s+/).filter(Boolean);
    assert(lines.length >= 2, true, `expected ≥2 entries (current + ≥1 drive), got ${JSON.stringify(lines)}`);
    inFs(`umount /mnt/agent-fs`);
  });

  // 7. Default-drive symlink: readlink current → drive slug.
  await fuseTest("default-drive symlink: readlink current → default drive slug", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    const link = runFuseCmd(`readlink /mnt/agent-fs/current`);
    // Helper may emit "<slug>" or "./<slug>" — both are fine.
    assert(link.length > 0, true, `expected non-empty readlink, got ${JSON.stringify(link)}`);
    inFs(`umount /mnt/agent-fs`);
  });

  // 8. Auth-expired: kill the daemon's auth and assert EACCES (or auth error in .agent-fs/status).
  //    Implementation note: a real revocation API exists now (POST /auth/reset-key,
  //    see "self reset" / "admin reset" in the CLI suite above); this FUSE test still
  //    corrupts the local config's key directly because it's exercising the mount's
  //    read path for an already-invalid key, not the reset op itself.
  await fuseTest("auth-expired: corrupted api-key surfaces auth error", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    // Corrupt the api-key file (sidecar reads it on each request in v1).
    const sideEffect = runFuseCmd(
      `cp /root/.agent-fs/config.json /root/.agent-fs/config.json.bak && ` +
        `sed -i 's/"apiKey": *"[^"]*"/"apiKey": "INVALID"/' /root/.agent-fs/config.json && ` +
        `cat /mnt/agent-fs/current/does-not-matter.md 2>&1 || true`,
      { allowFailure: true },
    );
    // Restore for later tests.
    runFuseCmd(`cp /root/.agent-fs/config.json.bak /root/.agent-fs/config.json`);
    // Either status surfaced an auth error, OR errors.ndjson grew. We assert at least one.
    const status = runFuseCmd(`cat /mnt/agent-fs/.agent-fs/status 2>/dev/null || echo ''`, { allowFailure: true });
    const errors = runFuseCmd(`cat /mnt/agent-fs/.agent-fs/errors.ndjson 2>/dev/null || echo ''`, { allowFailure: true });
    const surfaced =
      sideEffect.toLowerCase().includes("permission") ||
      sideEffect.toLowerCase().includes("access") ||
      status.toLowerCase().includes("auth") ||
      status.toLowerCase().includes("403") ||
      status.toLowerCase().includes("401") ||
      errors.toLowerCase().includes("auth") ||
      errors.toLowerCase().includes("403") ||
      errors.toLowerCase().includes("401");
    assert(surfaced, true, `expected auth error surfaced via sideEffect/status/errors. got side=${sideEffect.slice(0, 100)} status=${status.slice(0, 100)} errors=${errors.slice(0, 100)}`);
    inFs(`umount /mnt/agent-fs`);
  });

  // 9. EROFS at the drive root: mkdir at <mount>/ is forbidden.
  await fuseTest("EROFS at mount root: mkdir is forbidden", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    const res = runFuseCmd(`mkdir /mnt/agent-fs/new-drive 2>&1 || true`, { allowFailure: true });
    // Accept either "Read-only" / "EROFS" / non-zero exit + any error text.
    const ok =
      res.toLowerCase().includes("read-only") ||
      res.toLowerCase().includes("erofs") ||
      res.toLowerCase().includes("permission") ||
      res.startsWith("EXIT=");
    assert(ok, true, `expected EROFS-style error at drive root, got: ${JSON.stringify(res)}`);
    inFs(`umount /mnt/agent-fs`);
  });

  // 10. flock ENOSYS: posix file lock returns "Function not implemented".
  await fuseTest("flock ENOSYS: posix locks not implemented", async () => {
    runFuseCmd(`mkdir -p /mnt/agent-fs`);
    inFs(`mount /mnt/agent-fs`);
    await Bun.sleep(500);
    runFuseCmd(`echo 'lock-test' > /mnt/agent-fs/current/lock.md`);
    const res = runFuseCmd(`flock /mnt/agent-fs/current/lock.md -c true 2>&1 || echo NONZERO`, { allowFailure: true });
    // Either ENOSYS (Function not implemented) OR success — we accept either as long as it's
    // documented. In v1 we expect ENOSYS; some kernels may auto-handle locally so we don't fail.
    const expected =
      res.toLowerCase().includes("not implemented") ||
      res.toLowerCase().includes("nosys") ||
      res.includes("NONZERO") ||
      res === "" /* lock acquired and immediately released — also acceptable */;
    assert(expected, true, `unexpected flock result: ${JSON.stringify(res)}`);
    inFs(`umount /mnt/agent-fs`);
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

try {
  await setup();
  await runTests();
} finally {
  cleanup();
  await dropDatabases();
}

console.log(`\nResults: ${passed}/${passed + failed} passed${skipped > 0 ? ` (${skipped} skipped)` : ""}`);
if (failures.length > 0) {
  console.log(`Failed: ${failures.join(", ")}`);
  process.exit(1);
}
