import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStorageAdapter, getS3Key, initOtel, observeGauge, shutdownOtel, traceEmbeddingProvider, withSpan } from "@/core";
import type { EmbeddingProvider } from "@/core";
import { traceDatabase } from "@/core/db/trace-db.js";
import { flushOtel } from "@/core/otel.js";
import { processDueWebhooks } from "@/core/webhooks/worker.js";
import { startFtsSearchWorker, stopFtsSearchWorker } from "@/storage-sqlite/fts-worker.js";
import { createTestDb, onPostgres, rawDb } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";
import { dispatchIpc } from "../ipc/handlers.js";
import { CLIENT, ERROR, SERVER, startOtlpCollector, type Span } from "./otlp-collector.js";

// What happens below a request: storage, SQL, search, embeddings, webhooks and
// the mount socket. Set up like otel.test.ts: act once, then read the export.

const CONTENT = "the quick brown fox signed the merger";
const LARGE = new Uint8Array(32 * 1024 * 1024).fill(97);
/** How long the slow client waits between the headers and the body. */
const PAUSE_MS = 300;
const RECEIVER = "https://hooks.example.com/receiver-secret-path";
const ENV = {
  OTEL_TRACE_DB_STATEMENTS: "true",
  AGENT_FS_SECRETS_KEY: Buffer.alloc(32, 9).toString("base64"),
  // No DNS lookup, so the test runs without a network.
  AGENT_FS_WEBHOOK_ALLOWED_HOSTS: "hooks.example.com",
};

const trace = (n: number) => n.toString(16).padStart(32, "b");
const savedEnv = { ...process.env };
const collector = startOtlpCollector();
const { spans } = collector;
const delivered: Headers[] = [];
let home: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "agent-fs-otel-spans-"));
  Object.assign(process.env, ENV, { AGENT_FS_HOME: home, OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint });
  await initOtel("api");

  const dbPath = join(home, "test.db");
  const db = traceDatabase(createTestDb(dbPath));
  const raw = rawDb(db);
  const s3 = createStorageAdapter({ provider: "local", root: join(home, "files") });
  let embedded = () => {};
  const indexed = new Promise<void>((resolve) => (embedded = resolve));
  const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
  const provider = traceEmbeddingProvider({
    name: "fake",
    dimensions: 768,
    embedQuery: async () => vector,
    async embedDocuments(texts) {
      embedded();
      return texts.map(() => vector);
    },
  } satisfies EmbeddingProvider);
  if (!onPostgres) startFtsSearchWorker(db.$client, dbPath, { log() {} });
  observeGauge("agentfs.embedding.queue.depth", "test", () => 3);

  const app = createApp(db, s3, provider);
  let apiKey = "";
  const post = async (path: string, n: number, body: unknown) => {
    const res = await app.request(path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        traceparent: `00-${trace(n)}-00f067aa0ba902b7-01`,
      },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };
  const register = await app.request("/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: "otel@example.com" }),
    headers: { "Content-Type": "application/json" },
  });
  const user = (await register.json()) as any;
  apiKey = user.apiKey;
  const ops = `/orgs/${user.orgId}/ops`;

  await post(ops, 1, { op: "write", path: "/dir/secret-name.md", content: CONTENT });
  await indexed;
  await post(ops, 2, { op: "fts", pattern: "brown" });
  await post(ops, 3, { op: "search", query: "who signed" });

  await post(ops, 4, { op: "webhook-create", url: RECEIVER, eventTypes: ["comment.created"] });
  await post(ops, 5, { op: "comment-add", path: "/dir/secret-name.md", body: "a comment body" });
  const statuses = [500, 200];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    delivered.push(new Headers(init.headers));
    return new Response("answer", { status: statuses.shift() });
  }) as unknown as typeof fetch;
  await processDueWebhooks(db, { fetchImpl });
  await processDueWebhooks(db, { fetchImpl, now: () => Date.now() + 3_600_000 });

  const ipc = { db, s3, embeddingProvider: null, resolveApiKey: () => apiKey };
  const { drives: [mounted] } = (await dispatchIpc(ipc, { op: "list_drives" })) as any;
  await dispatchIpc(ipc, { op: "read_dir", drive: mounted.slug, path: "/dir" });
  await dispatchIpc(ipc, { op: "made-up op" });
  await dispatchIpc(ipc, { op: "ping" });

  // Large downloads: read to the end after a pause, HEAD, a failure halfway, and a client that leaves.
  const { defaultDriveId } = (await (await app.request("/auth/me", { headers: { Authorization: `Bearer ${apiKey}` } })).json()) as any;
  await post(ops, 6, { op: "write", path: "/large.bin", content: "x" });
  const largeKey = getS3Key(user.orgId, defaultDriveId, "/large.bin");
  await s3.putObject(largeKey, LARGE);
  const large = `/orgs/${user.orgId}/drives/${defaultDriveId}/files/large.bin/raw`;
  const as = (n: number) => ({ Authorization: `Bearer ${apiKey}`, traceparent: `00-${trace(n)}-00f067aa0ba902b7-01` });

  const slow = await app.request(large, { headers: as(7) });
  await Bun.sleep(PAUSE_MS);
  expect((await slow.bytes()).length).toBe(LARGE.length);

  expect((await app.request(large, { method: "HEAD", headers: as(8) })).headers.get("content-length")).toBe(String(LARGE.length));

  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  const client = new AbortController();
  const left = await fetch(new URL(large, server.url), { headers: as(9), signal: client.signal });
  await left.body!.getReader().read();
  client.abort();
  // The server hears of it a moment later. Without the end of that span, this waits until the timeout.
  while (!spans.some((s) => s.traceId === trace(9) && s.kind === SERVER)) {
    await Bun.sleep(10);
    await flushOtel();
  }

  const cut = (await app.request(large, { headers: as(10) })).body!.getReader();
  await cut.read();
  truncateSync(join(home, "files", largeKey), 0);
  await expect((async () => { while (!(await cut.read()).done); })()).rejects.toThrow("truncated");

  await withSpan("sql failure", async () => {
    await expect(raw.query("INSERT INTO meta SELECT value, ? FROM no_such_table").run("bound-secret")).rejects.toThrow();
  });
  let release = Promise.resolve();
  await new Promise<void>((opened) => {
    release = db.transaction(async () => {
      opened();
      await Bun.sleep(PAUSE_MS);
    });
  });
  await withSpan("behind a transaction", async () => {
    await raw.query("SELECT 1").get();
  });
  await release;
  await withSpan("missing object", async () => {
    await s3.headObject("no/such/key").catch(() => {});
  });
  // Outside a span: a background loop. Only the metric counts it.
  await raw.query("SELECT 'background' AS loop").get();

  await shutdownOtel();
  // Off again: neither may reach the collector or fail.
  await raw.query("SELECT 'after shutdown' AS loop").get();
  if (onPostgres) return;
  stopFtsSearchWorker(db.$client);
  await db.close();
}, 30_000);

afterAll(async () => {
  await shutdownOtel();
  collector.stop();
  for (const name of [...Object.keys(ENV), "AGENT_FS_HOME", "OTEL_EXPORTER_OTLP_ENDPOINT"]) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(home, { recursive: true, force: true });
});

const find = (name: string, traceId?: string): Span => {
  const span = spans.find((s) => s.name === name && (!traceId || s.traceId === traceId));
  if (!span) throw new Error(`no span "${name}" in ${JSON.stringify(spans.map((s) => s.name))}`);
  return span;
};
const childrenOf = (parent: Span) => spans.filter((s) => s.parentSpanId === parent.spanId);
const isSql = (s: Span) => "db.system" in s.attributes;
const ms = (s: Span) => Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e6;

describe("storage", () => {
  test("a call is a CLIENT span under its op, with a size and no key", () => {
    const op = find("op write", trace(1));
    const put = childrenOf(op).find((s) => s.name === "storage putObject");
    expect(put).toMatchObject({
      kind: CLIENT,
      attributes: { "agentfs.storage.provider": "local", "agentfs.operation": "putObject", "agentfs.storage.bytes": CONTENT.length },
    });
  });

  test("a missing object is an answer, not a failure", () => {
    const [head] = childrenOf(find("missing object"));
    expect(head!.attributes["error.type"]).toBeString();
    expect(head!.status.code ?? 0).toBe(0);
  });
});

describe("a streamed download", () => {
  const GET = "GET /orgs/{orgId}/drives/{driveId}/files/*";
  const both = (n: number, method = GET) => [find(method, trace(n)), find("storage getObjectStream", trace(n))] as const;

  test("lasts until its last byte, and the metrics only until the answer", () => {
    const [request, storage] = both(7);
    expect(storage.parentSpanId).toBe(request.spanId);
    expect(ms(request)).toBeGreaterThanOrEqual(PAUSE_MS);
    expect(ms(storage)).toBeGreaterThanOrEqual(PAUSE_MS);
    expect(storage.attributes).toMatchObject({ "agentfs.storage.provider": "local", "agentfs.storage.bytes": LARGE.length });
    expect(storage.attributes).not.toHaveProperty("agentfs.storage.cancelled");

    const answered = collector.points("agentfs.storage.call.duration")
      .find((p) => p.attributes["agentfs.operation"] === "getObjectStream" && !p.attributes["error.type"]);
    expect(answered!.count).toBe(3);
    expect(answered!.sum).toBeLessThan(PAUSE_MS);
  });

  test("ends when the client leaves, with the bytes read until then", () => {
    const [request, storage] = both(9);
    expect(storage.attributes["agentfs.storage.cancelled"]).toBe(true);
    expect(storage.attributes["agentfs.storage.bytes"]).toBeLessThan(LARGE.length);
    for (const span of [request, storage]) expect(span.status.code ?? 0).toBe(0);
  });

  test("ends for a HEAD, which reads nothing", () => {
    const [, storage] = both(8, GET.replace("GET", "HEAD"));
    expect(storage.attributes).toMatchObject({ "agentfs.storage.bytes": 0, "agentfs.storage.cancelled": true });
  });

  test("a failure after the headers marks both spans failed, without its message", () => {
    for (const span of both(10)) {
      expect(span).toMatchObject({ status: { code: ERROR }, attributes: { "error.type": "Error" } });
    }
    expect(collector.payload()).not.toContain("truncated");
  });
});

describe("search", () => {
  test.skipIf(onPostgres)("a full-text query reports the wait for the worker and the scan apart", () => {
    const [query] = childrenOf(find("op fts", trace(2))).filter((s) => !isSql(s));
    expect(query).toMatchObject({ name: "search fts", kind: CLIENT, attributes: { "agentfs.search.kind": "fts", "agentfs.search.worker": true } });
    const { "agentfs.search.queue_ms": queue, "agentfs.search.scan_ms": scan } = query!.attributes as Record<string, number>;
    expect(queue).toBeGreaterThanOrEqual(0);
    expect(scan).toBeGreaterThan(0);
  });

  test("a hybrid search shows its embedding call and both index queries", () => {
    const names = spans.filter((s) => s.traceId === trace(3) && !isSql(s)).map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["embedding embedQuery", "search fts", "search vector"]));
  });
});

describe("work that outlives its request opens its own trace", () => {
  test("embedding a written file", () => {
    const job = find("embedding index");
    expect(job.traceId).not.toBe(trace(1));
    expect(job.parentSpanId ?? "").toBe("");
    expect(childrenOf(job).find((s) => s.name === "embedding embedDocuments")?.attributes).toMatchObject({
      "agentfs.embedding.provider": "fake",
      "agentfs.embedding.inputs": 1,
    });
  });

  test("a webhook delivery, which sends no trace header and exports no address", () => {
    const [failed, sent] = spans.filter((s) => s.name === "webhook deliver");
    expect(failed).toMatchObject({ kind: CLIENT, status: { code: ERROR }, attributes: { "http.response.status_code": 500 } });
    expect(sent!.attributes["http.response.status_code"]).toBe(200);
    expect(sent!.parentSpanId ?? "").toBe("");
    expect(delivered).toHaveLength(2);
    for (const headers of delivered) {
      expect(headers.has("traceparent")).toBe(false);
      expect(headers.has("tracestate")).toBe(false);
    }
  });
});

test("a mount call is a SERVER span with a bounded name, and a ping has none", () => {
  const names = spans.filter((s) => s.name.startsWith("ipc ")).map((s) => [s.name, s.kind]);
  expect(names).toEqual([["ipc list_drives", SERVER], ["ipc read_dir", SERVER], ["ipc _OTHER", SERVER]]);
});

describe("SQL", () => {
  test("statements are children of the op, in order, with placeholders", () => {
    const statements = childrenOf(find("op write", trace(1))).filter(isSql);
    const names = statements.map((s) => s.name);
    expect(names.some((n) => n.startsWith("BEGIN"))).toBe(true);
    expect(names).toContain("INSERT files");
    expect(names).toContain("COMMIT");
    const insert = statements.find((s) => s.name === "INSERT files")!;
    expect(insert.attributes).toMatchObject({ "db.system": onPostgres ? "postgresql" : "sqlite", "db.operation": "INSERT", "db.sql.table": "files" });
    expect(insert.attributes["db.statement"]).toMatch(onPostgres ? /^insert into "files" .*\$1/ : /^insert into "files" .*\?/);
  });

  test("a failed statement names its code, not its message", () => {
    const [failed] = childrenOf(find("sql failure"));
    expect(failed).toMatchObject({ name: "INSERT meta", status: { code: ERROR }, attributes: { "error.type": onPostgres ? "ERR_POSTGRES_SERVER_ERROR" : "SQLITE_ERROR" } });
  });

  test.skipIf(onPostgres)("the wait for another request's transaction is not part of a statement", () => {
    const waiting = find("behind a transaction");
    expect(ms(waiting)).toBeGreaterThan(PAUSE_MS / 2);
    expect(ms(childrenOf(waiting)[0]!)).toBeLessThan(PAUSE_MS / 2);
  });

  test.skipIf(!onPostgres)("the statements of an index query are its children", () => {
    const query = find("search fts", trace(2));
    // The common words, the weights of the words of this query, and the files.
    expect(childrenOf(query).map((s) => s.attributes["db.system"])).toEqual(["postgresql", "postgresql", "postgresql"]);
  });

  test("a statement outside a span opens no trace", () => {
    expect(spans.filter((s) => isSql(s) && !s.parentSpanId)).toEqual([]);
    expect(collector.payload()).not.toContain("AS loop");
  });
});

test("metrics carry durations with bounded labels", () => {
  expect(collector.metrics()).toEqual(expect.arrayContaining([
    "agentfs.db.statement.duration",
    "agentfs.embedding.call.duration",
    "agentfs.embedding.queue.depth",
    "agentfs.op.duration",
    "agentfs.search.duration",
    "agentfs.storage.call.duration",
    "http.server.request.duration",
    "nodejs.eventloop.delay.max",
    "nodejs.eventloop.delay.p99",
  ]));
  const write = collector.points("agentfs.op.duration").find((p) => p.attributes["agentfs.op"] === "write");
  expect(write).toMatchObject({ count: 2, attributes: { "agentfs.op": "write" } });
  const request = collector.points("http.server.request.duration").find((p) => p.attributes["http.route"] === "/orgs/{orgId}/ops");
  // Seconds, as the convention asks; six requests in well under a minute each.
  expect(request!.count).toBe(6);
  expect(request!.sum).toBeLessThan(60);
  expect(collector.points("agentfs.embedding.queue.depth")).toMatchObject([{ asDouble: 3 }]);

  const allowed = new Set([
    "http.request.method", "http.route", "http.response.status_code", "error.type", "agentfs.op", "agentfs.operation",
    "agentfs.storage.provider", "agentfs.embedding.provider", "agentfs.search.kind", "db.operation", "db.sql.table",
  ]);
  for (const name of collector.metrics()) {
    for (const point of collector.points(name)) {
      expect(Object.keys(point.attributes).filter((key) => !allowed.has(key))).toEqual([]);
    }
  }
});

test("nothing exported holds content, a file name, a query, a parameter or an address", () => {
  for (const secret of ["quick brown", "secret-name", "who signed", "a comment body", "receiver-secret-path", "bound-secret", "no such table", "otel@example.com"]) {
    expect(collector.payload()).not.toContain(secret);
  }
});
