import {
  getConfig,
  getDatabaseUrl,
  DEFAULT_MAX_UPLOAD_BYTES,
  getHome,
  createStorageAdapter,
  createEmbeddingProviderFromEnv,
  storedFormat,
  hasChunks,
  runEmbeddingMigration,
  prepareHtmlTextRefresh,
  prepareImageEmbeddings,
  canRenderPdfPages,
  scheduleImageEmbeddings,
  migrationCpuShare,
  startServerTelemetry,
  isWebhookWorkerEnabled,
  startWebhookWorker,
  stopWebhookWorker,
  countEnabledWebhookSubscriptions,
  reconcileStorageIntents,
  endSharesOfDeletedFiles,
  endSharesOfFormerMembers,
  drainStorageIntents,
  bootStep,
  embeddingQueueDepth,
  initOtel,
  observeGauge,
  traceEmbeddingProvider,
  openDatabase,
  shutdownOtel,
} from "@/core";
import type { EmbeddingProvider } from "@/core";
import { join } from "node:path";
import { createApp } from "./app.js";
import { startIpcServer } from "./ipc/server.js";
import { isSqlite, prepareFtsMigration, runEmbeddingStatusMigration, startSqliteSearch } from "@/storage-sqlite";
import { runPathNormalizationAtStartup } from "./startup-migrations.js";

const config = getConfig();

// Requests get a 502 from the proxy until the port opens, so each step before it logs its duration.
console.log(`boot: code loaded after ${Math.round(performance.now())} ms`);

// OpenTelemetry, only with OTEL_EXPORTER_OTLP_ENDPOINT set (docs/observability.md).
await bootStep("tracing setup", () => initOtel("api"));
observeGauge("agentfs.embedding.queue.depth", "On-write embedding jobs that wait for a slot or run now", embeddingQueueDepth);

// Initialize database
const databaseUrl = getDatabaseUrl();
if (databaseUrl) {
  const { holdServerLock } = await import("@/storage-postgres");
  await bootStep("server lock", () => holdServerLock(databaseUrl, () => {
    console.error("Another agent-fs server took over the Postgres database. Stopping");
    process.exit(1);
  }));
}
const db = await bootStep("open database", () => openDatabase());
// Upgrades of database files that older releases wrote.
if (isSqlite(db)) {
  const sqlite = db.$client;
  bootStep("bare path check", () => runPathNormalizationAtStartup(sqlite));
  // Extend the legacy text status constraint before any indexer starts.
  // Fresh databases already admit skipped in CREATE_TABLES_SQL.
  bootStep("embedding status migration", () => runEmbeddingStatusMigration(sqlite));

  // Databases from before 0.13.1 carry the old full-text index layout. Swap the
  // name over now (instant DDL) so every write from here on lands in the new
  // layout; the row copy itself runs in the background once we are listening
  // (startSqliteSearch), in small batches, so /health keeps answering and a
  // restart resumes it.
  bootStep("full-text index check", () => prepareFtsMigration(sqlite));
}

// Initialize the storage adapter for the configured backend (S3/MinIO or
// local-FS). The factory also applies the test-only AGENT_FS_CAPABILITY_OVERRIDE
// overlay used by the e2e suite (folded in from here in step-4).
const s3 = createStorageAdapter(config.s3);

// Reconcile the advertised versioning capability with the backend's ACTUAL
// state. The S3 adapter otherwise derives `versioningEnabled` purely from a
// config flag that onboarding never writes, so a bucket with versioning enabled
// would report `versioning: false` and the revert/diff capability gate would
// wrongly reject operations that would in fact succeed. checkVersioningEnabled()
// queries the bucket (the local-FS adapter returns true unconditionally). The
// test-only AGENT_FS_CAPABILITY_OVERRIDE (applied in the factory via
// Object.defineProperty) shadows the `capabilities` getter, so this field write
// cannot clobber a forced-off override used by the e2e gating tests.
try {
  s3.versioningEnabled = await bootStep("storage versioning check", () => s3.checkVersioningEnabled());
  // Opt-in, since versioning keeps every overwritten object: without it a
  // bucket cannot serve revert or historical diff.
  if (!s3.versioningEnabled && process.env.S3_ENABLE_VERSIONING === "true") {
    const enabled = await s3.enableVersioning();
    console.log(enabled ? "storage bucket versioning enabled" : "could not enable storage bucket versioning (check the key's permissions)");
  }
} catch (err) {
  console.warn("Could not reconcile storage versioning capability:", err);
}

// Initialize embedding provider (graceful failure — semantic search unavailable if this fails)
let embeddingProvider: EmbeddingProvider | null = null;
try {
  const created = await bootStep("embedding provider", async () => createEmbeddingProviderFromEnv(config.embedding, {
    storedFormat: await storedFormat(db),
    hasChunks: await hasChunks(db),
    log: (message) => console.log(message),
  }));
  embeddingProvider = created && traceEmbeddingProvider(created);
} catch (err) {
  console.warn("Embedding provider unavailable, semantic search disabled:", err);
}

await bootStep("PDF renderer check", () => canRenderPdfPages(embeddingProvider));
let imageEmbeddingsPending = false;

// Re-embed files whose vectors predate the current provider or vector format,
// plus any file whose on-write embedding never ran. Background, resumable.
// Reserve the shared slot before requests can schedule image work.
const provider = embeddingProvider;
const embeddingMigration = provider
  ? runEmbeddingMigration(db, s3, provider, {
    log: (msg) => console.log(msg),
    cpuShare: migrationCpuShare(process.env.AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE),
    afterMigration: async () => {
      try {
        imageEmbeddingsPending = await bootStep("image queue check", () => prepareImageEmbeddings(db, provider));
      } catch (err) {
        console.error("image embedding preparation failed (will retry on next start):", err);
      }
    },
  })
  : null;
// That pass needs a provider. Without one, queue existing HTML files once, so `agent-fs reindex` refreshes their text.
if (!provider) await prepareHtmlTextRefresh(db);

// Settle writes a crash or kill cut off between the storage call and the
// database commit (ops/storage-intent.ts), before serving reads. Bounded so an
// unreachable store cannot hold the boot; the rest finishes in the background
// and anything still unsettled is retried by the sweep below.
const logIntent = (msg: string) => console.log(msg);
// The embedding migration above starts during this wait, so this duration includes its queue checks.
await bootStep("interrupted writes", () => Promise.race([
  reconcileStorageIntents({ db, s3, embeddingProvider }, { log: logIntent }),
  Bun.sleep(5_000),
]));
// After the step above, which records deletes that a crash cut off.
const endedShares = await bootStep("links of deleted files", () => endSharesOfDeletedFiles(db));
if (endedShares > 0) console.log(`Revoked ${endedShares} share links whose file was deleted or moved`);
const endedMemberShares = await bootStep("links of former members", () => endSharesOfFormerMembers(db));
if (endedMemberShares > 0) console.log(`Revoked ${endedMemberShares} share links whose creator is no longer in the drive`);
// Ops that failed mid-way (a storage timeout that may still have landed) leave
// their intent behind; settle those once they are a minute old.
setInterval(() => {
  void reconcileStorageIntents({ db, s3, embeddingProvider }, { olderThanMs: 60_000, log: logIntent });
}, 60_000).unref();

// Create app
const app = createApp(db, s3, embeddingProvider);

// Start server
const server = Bun.serve({
  fetch: app.fetch,
  maxRequestBodySize: config.server.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES,
  port: config.server.port,
  hostname: config.server.host,
  // Bun closes a connection idle for 10 s by default, which dropped a GET that
  // was still waiting on storage with no answer at all. Stay above the 15 s
  // storage deadline so the client gets the 503 instead.
  idleTimeout: 60,
});

console.log(`boot: port open after ${Math.round(performance.now())} ms`);
console.log(`agent-fs daemon running on http://${server.hostname}:${server.port}`);

// FTS5 spends its time inside SQLite: the MATCH scan, the ORDER BY rank over
// every candidate, and snippet() per returned row. A query matching a common
// token can stall the whole server, and so can a vector scan, so both run on
// worker threads. A daemon without query embeddings cannot use the vector index.
if (isSqlite(db)) startSqliteSearch(db, { vectors: provider !== null, log: (msg) => console.log(msg) });

if (provider && embeddingMigration) {
  embeddingMigration
    .then((r) => {
      if (!r) return;
      console.log(`embedding migration done: ${r.indexed} embedded, ${r.failed} failed, ${r.skipped} skipped, ${r.superseded} superseded`);
    })
    .catch((err) => {
      console.error("embedding migration failed (will resume on next start):", err);
    })
    .finally(() => {
      if (imageEmbeddingsPending) {
        void scheduleImageEmbeddings(db, s3, provider, {
          log: (msg) => console.log(msg),
          cpuShare: migrationCpuShare(process.env.AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE),
        });
      }
    });
}

// Anonymized telemetry: `server.started` now, `server.heartbeat` every 24h
// and once more on graceful shutdown.
// Opt out with ANONYMIZED_TELEMETRY=false or DO_NOT_TRACK=1 (docs/telemetry.md).
const stopTelemetry = bootStep("usage counts", () => startServerTelemetry(db));

// Outbound webhooks. The worker runs only where AGENT_FS_WEBHOOK_WORKER is
// set (exactly one process per database). Deliveries wait in SQLite until it
// runs, so a restart loses nothing. An invalid AGENT_FS_WEBHOOK_ALLOWED_HOSTS
// stops the boot here rather than leaving hooks silently undelivered.
if (isWebhookWorkerEnabled(process.env)) {
  try {
    startWebhookWorker(db);
  } catch (err) {
    console.error("webhook worker failed to start:", err instanceof Error ? err.message : err);
    process.exit(1);
  }
  console.log("webhook worker running");
} else {
  const subscriptions = await countEnabledWebhookSubscriptions(db);
  if (subscriptions > 0) {
    console.warn(
      `webhook worker disabled (AGENT_FS_WEBHOOK_WORKER unset): ${subscriptions} subscriptions will not deliver`,
    );
  }
}

// Event-loop lag watchdog. A synchronous operation that blocks the loop
// (the prod wedge: /health dead for minutes while the process sits at
// ~7% CPU) delays this timer along with everything else — when the loop
// finally unblocks, we log how long it was stalled so the incident can be
// correlated with the request-log's unmatched `-->` lines. It cannot fire
// DURING a permanent wedge; the request start-lines cover that case.
let watchdogLast = performance.now();
setInterval(() => {
  const now = performance.now();
  const stalledMs = now - watchdogLast - 1_000;
  if (stalledMs > 5_000) {
    console.error(
      `event-loop was blocked for ~${(stalledMs / 1000).toFixed(1)}s ` +
        `(rss=${Math.round(process.memoryUsage.rss() / 1024 / 1024)}MB)`,
    );
  }
  watchdogLast = now;
}, 1_000).unref();

// Start the IPC listener on a Unix socket alongside the HTTP listener.
// The FUSE helper connects here for length-prefixed-msgpack request /
// response. Failures here don't take down the HTTP listener — we log and
// continue (HTTP-only operation remains valid).
const socketPath = join(getHome(), "agent-fs.sock");
let ipcServer: ReturnType<typeof startIpcServer> | null = null;
try {
  ipcServer = startIpcServer(socketPath, {
    db,
    s3,
    embeddingProvider,
    appUrl: config.appUrl,
    // Reread the persisted config on every call rather than closing over the
    // startup `config` const above: a self-reset (`auth reset-key`) rewrites
    // config.json in place, and getConfig() has no cache, so this keeps
    // in-flight and newly-mounted FUSE connections authenticated without a
    // daemon restart.
    resolveApiKey: () => getConfig().auth?.apiKey ?? null,
  });
  console.log(`agent-fs IPC listening on ${socketPath}`);
} catch (err) {
  console.warn("IPC listener unavailable:", err);
}

// Graceful shutdown
// The final telemetry flush is bounded (~1.5s) so shutdown never hangs on it.
const SHUTDOWN_DRAIN_MS = 8_000;
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("Shutting down...");
  if (ipcServer) ipcServer.stop();
  // Let in-flight requests and ops finish so no write exits between its
  // storage call and its commit. Bounded under Docker's 10 s stop grace; a
  // write cut off past it is settled by the intent sweep on the next boot.
  await Promise.race([
    Promise.all([server.stop(), drainStorageIntents()]),
    Bun.sleep(SHUTDOWN_DRAIN_MS),
  ]);
  // A send cut short keeps its row pending, so the next start resends it.
  await Promise.race([stopWebhookWorker().catch(() => {}), Bun.sleep(2000)]);
  await Promise.all([stopTelemetry().catch(() => {}), shutdownOtel()]);
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
