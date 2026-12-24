import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, createStorageAdapter, initOtel, isOtelEnabled, shutdownOtel } from "@/core";
import { createApp } from "../app.js";
import { redactShareToken } from "../middleware/request-log.js";

// Every request runs once in beforeAll against a real SDK that exports to the
// loopback OTLP collector below, then each test reads what arrived there.

type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceState?: string;
  name: string;
  kind: number;
  status: { code?: number; message?: string };
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
};

const SERVER = 2; // SPAN_KIND_SERVER in OTLP
const ERROR = 2; // STATUS_CODE_ERROR in OTLP
const CONTENT = "the quick brown fox signed the merger";
const ENV = {
  OTEL_SERVICE_NAME: "files",
  OTEL_RESOURCE_ATTRIBUTES: "service.namespace=acme,service.name=ignored,team=a%20b",
  OTEL_EXPORTER_OTLP_HEADERS: "x-collector-key=collector-secret-value",
};

/** A distinct caller trace per request, so each test finds its own spans. */
const trace = (n: number) => n.toString(16).padStart(32, "a");
const caller = (n: number) => ({
  traceparent: `00-${trace(n)}-00f067aa0ba902b7-01`,
  tracestate: "vendor=value",
});

const savedEnv = { ...process.env };
let collector: ReturnType<typeof Bun.serve>;
let home: string;
let apiKey: string;
let shareToken: string;
let siteToken: string;
let payload = "";
let resource: Record<string, unknown> = {};
const spans: Span[] = [];

const attributes = (list: Array<{ key: string; value: Record<string, unknown> }> = []) =>
  Object.fromEntries(list.map(({ key, value }) => [key, Object.values(value)[0]]));

beforeAll(async () => {
  collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const text = await req.text();
      payload += text;
      for (const { resource: r, scopeSpans } of JSON.parse(text).resourceSpans ?? []) {
        resource = attributes(r.attributes);
        for (const scope of scopeSpans) {
          for (const s of scope.spans) {
            spans.push({
              ...s,
              attributes: attributes(s.attributes),
              events: (s.events ?? []).map((e: any) => ({ name: e.name, attributes: attributes(e.attributes) })),
            });
          }
        }
      }
      return Response.json({});
    },
  });
  home = mkdtempSync(join(tmpdir(), "agent-fs-otel-"));
  Object.assign(process.env, ENV, {
    AGENT_FS_HOME: home,
    OTEL_EXPORTER_OTLP_ENDPOINT: collector.url.origin,
  });

  await initOtel("api");
  const db = createDatabase(join(home, "test.db"));
  const s3 = createStorageAdapter({ provider: "local", root: join(home, "files") });
  const app = createApp(db, s3);
  const call = (path: string, headers: Record<string, string>, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}`, ...headers },
    });
  const post = (path: string, headers: Record<string, string>, body: unknown) =>
    call(path, headers, { method: "POST", body: JSON.stringify(body) });

  // A config that breaks while the server runs. Telemetry must not turn it into a failed request.
  writeFileSync(join(home, "config.json"), "{ broken");
  const missing = `/invites/${"i".repeat(43)}`;
  expect((await call(missing, caller(7))).status).toBe(404);
  rmSync(join(home, "config.json"));
  // The Host header is part of the URL here, and nothing validates it.
  const badHost = Object.defineProperty(new Request("http://x/"), "url", { value: `http://a b${missing}` });
  expect((await app.fetch(badHost)).status).toBe(404);

  const user = (await (await post("/auth/register", caller(1), { email: "otel@example.com" })).json()) as any;
  apiKey = user.apiKey;
  const ops = `/orgs/${user.orgId}/ops`;
  const me = (await (await call("/auth/me", {})).json()) as any;
  const drive = `/orgs/${user.orgId}/drives/${me.defaultDriveId}`;

  expect((await post(ops, caller(2), { op: "write", path: "/a.md", content: CONTENT })).status).toBe(200);
  const put = await call(`${drive}/files/b.bin/raw`, { ...caller(3), "Content-Type": "application/octet-stream" }, { method: "PUT", body: CONTENT });
  expect(put.status).toBe(200);
  const mcp = await post("/mcp", { ...caller(4), Accept: "application/json, text/event-stream" }, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cat", arguments: { path: "/a.md" } },
  });
  expect(await mcp.text()).toContain("quick brown fox");

  const share = (await (await post(ops, caller(5), { op: "share-create", path: "/a.md" })).json()) as any;
  shareToken = share.sharePath.replace("/share/", "");
  expect((await call(`/share/${shareToken}/download?password=hunter2hunter2`, caller(6))).status).toBe(200);
  for (const path of [`/share//${shareToken}`, `/share%2F${shareToken}`, `/SHARE/${shareToken}`]) {
    expect((await call(path, {})).status).toBe(404);
  }
  await post(ops, {}, { op: "write", path: "/pages/index.html", content: "<p>page</p>" });
  const site = (await (await post(ops, {}, { op: "share-create", path: "/pages" })).json()) as any;
  siteToken = site.sharePath.replace(/^\/site\/|\/$/g, "");
  expect((await call(`/site/${siteToken}/index.html`, {})).status).toBe(200);
  // `/site/*` matches these, so each one is a request with a route and a live token in its path.
  for (const path of [`/site//${siteToken}/`, `/site///${siteToken}/index.html`, `/site/%2F${siteToken}/`, `/site/%2f/${siteToken}/`]) {
    expect((await call(path, {})).status).toBe(404);
  }
  await call(`/orgs/${user.orgId}/public`, caller(8));

  expect((await call(ops, { ...caller(9), Authorization: "Bearer af_wrong" }, { method: "POST" })).status).toBe(401);
  expect((await post(ops, caller(10), { op: "made-up-op" })).status).toBe(400);
  const leakyAgent = { "User-Agent": "sent collector-secret-value by mistake" };
  expect((await post(ops, { ...caller(11), ...leakyAgent }, { op: "cat", path: "/missing.md" })).status).toBe(404);
  expect((await call("/nowhere/at/all", { ...caller(12), "User-Agent": `${"x".repeat(1000)} ${apiKey}` })).status).toBe(404);

  expect((await call("/health", caller(13))).status).toBe(200);
  await call("/ready", caller(13));
  await call(`${drive}/presence`, caller(13));
  const events = await call(`${drive}/events`, caller(13));
  expect(events.status).toBe(200);
  await events.body?.cancel();

  const getObject = s3.getObject;
  s3.getObject = async () => {
    // A message can hold a line that looks like a stack frame.
    throw new TypeError(`cannot parse\n    at ${CONTENT} (x:1:1)\n`);
  };
  expect((await call(`${drive}/files/b.bin/raw`, caller(14))).status).toBe(500);
  s3.getObject = getObject;

  // No Content-Length, so the limit trips while the body is read.
  const tooLarge = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
  });
  expect((await call(ops, caller(15), { method: "POST", body: tooLarge })).status).toBe(413);

  await shutdownOtel();
}, 30_000);

afterAll(async () => {
  await shutdownOtel();
  collector.stop(true);
  for (const name of [...Object.keys(ENV), "AGENT_FS_HOME", "OTEL_EXPORTER_OTLP_ENDPOINT"]) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(home, { recursive: true, force: true });
});

const inTrace = (n: number) => spans.filter((s) => s.traceId === trace(n));
const byRoute = (route: string) => spans.filter((s) => s.attributes["http.route"] === route);

describe("trusted callers", () => {
  test("the server joins the caller's trace: caller, request, op", () => {
    const [server, op, ...rest] = inTrace(2).sort((a, b) => b.kind - a.kind);
    expect(server).toMatchObject({
      name: "POST /orgs/{orgId}/ops",
      kind: SERVER,
      parentSpanId: "00f067aa0ba902b7",
      traceState: "vendor=value",
      attributes: {
        "http.request.method": "POST",
        "http.route": "/orgs/{orgId}/ops",
        "http.response.status_code": 200,
        "agentfs.op": "write",
      },
    });
    expect(op).toMatchObject({ name: "op write", parentSpanId: server!.spanId });
    expect(rest).toEqual([]);
  });

  test("a raw upload and an MCP tool call get an op span too", () => {
    for (const [n, request, op] of [
      [3, "PUT /orgs/{orgId}/drives/{driveId}/files/*", "op write-raw"],
      [4, "POST /mcp", "op cat"],
    ] as const) {
      const server = inTrace(n).find((s) => s.kind === SERVER);
      expect(server?.name).toBe(request);
      expect(inTrace(n).find((s) => s.name === op)?.parentSpanId).toBe(server!.spanId);
    }
  });
});

describe("untrusted callers start their own trace", () => {
  test("public routes, registration and a rejected key ignore traceparent", () => {
    for (const n of [1, 6, 7, 8, 9]) expect(inTrace(n)).toEqual([]);
    for (const [route, count] of [
      ["/auth/register", 1],
      ["/share/{token}/download", 1],
      ["/invites/{token}", 2],
      ["/orgs/{orgId}/public", 1],
    ] as const) {
      expect(byRoute(route)).toHaveLength(count);
      for (const span of byRoute(route)) expect(span.parentSpanId ?? "").toBe("");
    }
    const rejected = byRoute("/orgs/{orgId}/ops").filter((s) => s.attributes["http.response.status_code"] === 401);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.parentSpanId ?? "").toBe("");
  });
});

describe("noise and names", () => {
  test("probes, presence and the event stream open no span", () => {
    expect(inTrace(13)).toEqual([]);
    expect(spans.filter((s) => /health|ready|presence|events/.test(s.name))).toEqual([]);
  });

  test("a caller cannot invent span names", () => {
    expect(inTrace(10).map((s) => s.name)).toEqual(["POST /orgs/{orgId}/ops"]);
    expect(inTrace(12)).toMatchObject([{ name: "GET", attributes: { "http.response.status_code": 404 } }]);
    expect(inTrace(12)[0]!.attributes).not.toHaveProperty("http.route");
  });
});

describe("errors", () => {
  test("a body over the limit is a 413, not a failed span", () => {
    const [server] = inTrace(15);
    expect(server!.attributes["http.response.status_code"]).toBe(413);
    expect(server!.status.code ?? 0).toBe(0);
    expect(server!.events).toEqual([]);
  });

  test("a caller's mistake names its code and does not fail the span", () => {
    const op = inTrace(11).find((s) => s.name === "op cat");
    expect(op?.attributes["error.type"]).toBe("NOT_FOUND");
    for (const span of inTrace(11)) expect(span.status.code ?? 0).toBe(0);
  });

  test("an unexpected error fails the span with its type and frames, not its message", () => {
    const [server] = inTrace(14);
    expect(server!.status.code).toBe(ERROR);
    expect(server!.attributes).toMatchObject({ "http.response.status_code": 500, "error.type": "TypeError" });
    expect(server!.events).toHaveLength(1);
    expect(server!.events[0]!.attributes["exception.stacktrace"]).toContain("otel.test.ts");
  });
});

test("nothing exported holds content, keys, tokens or a query string", () => {
  expect(payload).toContain("/share/<token>/download");
  expect(payload).toContain("/site/<token>/index.html");
  for (const secret of ["quick brown", apiKey, apiKey.slice(0, 12), "af_wrong", shareToken, siteToken, "iiiiiiii", "hunter2", "collector-secret", "otel@example.com"]) {
    expect(payload).not.toContain(secret);
  }
});

test("a share token is redacted in the log and in spans, however the URL is mangled", () => {
  for (const path of ["/share/T", "/share//T", "/SITE/T", "//site/T", "/invites%2FT", "/site/%2f/T"]) {
    expect(redactShareToken(`${path}/x`)).toMatch(/^\/(share|site|invites)\/<token>\/x$/i);
  }
  expect(redactShareToken("/orgs/o/drives/d/files/share/T/raw")).toBe("/orgs/o/drives/d/files/share/T/raw");
});

test("the resource names the server process and keeps the configured attributes", () => {
  expect(resource).toMatchObject({
    "service.name": "files-api",
    "service.namespace": "acme",
    "agentfs.service.role": "api",
    team: "a b",
  });
  // The command line can hold file content and keys (`write --content`).
  expect(Object.keys(resource).filter((key) => key.startsWith("process."))).toEqual([]);
});

test("without an endpoint, or with OTEL_SDK_DISABLED, initOtel does nothing", async () => {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  await initOtel("api");
  expect(isOtelEnabled()).toBe(false);
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
  process.env.OTEL_SDK_DISABLED = "true";
  await initOtel("api");
  delete process.env.OTEL_SDK_DISABLED;
  expect(isOtelEnabled()).toBe(false);
});
