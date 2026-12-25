import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { createDatabase } from "../db/index.js";
import { fetchWithTrace, runDetached, traceMethods, withSpan } from "../otel.js";
import { scrubSecrets } from "../secret-scrubber.js";

const saved = { TRACEPARENT: process.env.TRACEPARENT, TRACESTATE: process.env.TRACESTATE };
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const PARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

describe("fetchWithTrace", () => {
  type Seen = { path: string; method: string; body: string; traceparent: string | null; tracestate: string | null };
  let seen: Seen[] = [];
  const record = async (req: Request) => {
    seen.push({
      path: new URL(req.url).pathname,
      method: req.method,
      body: await req.text(),
      traceparent: req.headers.get("traceparent"),
      tracestate: req.headers.get("tracestate"),
    });
  };
  const other = Bun.serve({
    port: 0,
    async fetch(req) {
      await record(req);
      return new Response("elsewhere");
    },
  });
  const api = Bun.serve({
    port: 0,
    async fetch(req) {
      await record(req);
      return new URL(req.url).pathname === "/moved" ? Response.redirect(other.url.href, 307) : new Response("ok");
    },
  });
  afterAll(() => {
    api.stop(true);
    other.stop(true);
  });
  const setEnv = (traceparent?: string, tracestate?: string) => {
    seen = [];
    delete process.env.TRACEPARENT;
    delete process.env.TRACESTATE;
    if (traceparent !== undefined) process.env.TRACEPARENT = traceparent;
    if (tracestate !== undefined) process.env.TRACESTATE = tracestate;
  };

  test("sends a valid W3C context from the environment and drops anything else", async () => {
    const sent = async (traceparent?: string, tracestate?: string) => {
      setEnv(traceparent, tracestate);
      await fetchWithTrace(api.url);
      return [seen[0]!.traceparent, seen[0]!.tracestate];
    };
    expect(await sent(PARENT)).toEqual([PARENT, null]);
    expect(await sent(PARENT, "a=b,c=d")).toEqual([PARENT, "a=b,c=d"]);
    expect(await sent()).toEqual([null, null]);
    expect(await sent(undefined, "a=b")).toEqual([null, null]);
    expect(await sent(PARENT, "a=b\r\nx-evil: 1")).toEqual([PARENT, null]);
    for (const bad of ["", "nonsense", PARENT.toUpperCase(), `${PARENT}\r\nx-evil: 1`, PARENT.replace(/^00/, "ff"),
      `00-${"0".repeat(32)}-00f067aa0ba902b7-01`, `00-4bf92f3577b34da6a3ce929d0e0e4736-${"0".repeat(16)}-01`]) {
      expect(await sent(bad)).toEqual([null, null]);
    }
  });

  test("a redirect is followed without the trace headers", async () => {
    setEnv(PARENT, "a=b");
    const res = await fetchWithTrace(new URL("/moved", api.url), { method: "POST", body: "content" });
    expect(await res.text()).toBe("elsewhere");
    expect(seen.at(-1)).toEqual({ path: "/", method: "POST", body: "content", traceparent: null, tracestate: null });
    expect(seen[0]!.traceparent).toBe(PARENT);

    setEnv(PARENT);
    const manual = await fetchWithTrace(new URL("/moved", api.url), { redirect: "manual" });
    expect(manual.status).toBe(307);
    expect(seen).toHaveLength(1);
  });
});

test("without telemetry withSpan just runs the work", async () => {
  expect(await withSpan("x", async (span) => {
    span.setAttributes({ a: 1 });
    return 42;
  })).toBe(42);
  await expect(withSpan("x", async () => { throw new Error("kept"); })).rejects.toThrow("kept");
});

test("without telemetry storage and the database are not wrapped", async () => {
  const target = { read: async () => 1 };
  expect(traceMethods(target, "x", "agentfs.storage.call.duration", { read: () => ({}) }, {})).toBe(target);
  const db = createDatabase(":memory:");
  expect(Object.hasOwn(db.client.driver, "execute")).toBe(false);
  await db.close();
});

test("runDetached leaves the caller's async context", () => {
  const als = new AsyncLocalStorage<string>();
  als.run("request", () => {
    expect(als.getStore()).toBe("request");
    expect(runDetached(() => als.getStore())).toBeUndefined();
  });
});

test("scrubSecrets removes token shapes and leaves ordinary text", () => {
  const key = `af_${"0a".repeat(32)}`;
  for (const [text, secret] of [
    [`key ${key} used`, key],
    ["whsec_c2VjcmV0LXZhbHVl", "c2VjcmV0"],
    ["Authorization: Bearer abc.def", "abc.def"],
    ["https://b.example/k?X-Amz-Signature=deadbeef&x=1", "deadbeef"],
    ["https://user:pa55word@host/x", "pa55word"],
    [`GET /share/${"t".repeat(43)}/raw`, "tttt"],
  ] as const) {
    expect(scrubSecrets(text)).not.toContain(secret);
    expect(scrubSecrets(text)).toContain("[REDACTED:");
  }
  const plain = "GET /orgs/1/drives/2/files/docs/share/notes.md 200 12ms";
  expect(scrubSecrets(plain)).toBe(plain);
});

test("the SDK loads only with an endpoint set, and in the CLI only with AGENT_FS_OTEL_CLI too", async () => {
  const endpoint = "http://127.0.0.1:9";
  const loaded = async (role: "api" | "cli", vars: Record<string, string> = {}) => {
    const script = `const seen = [];
      Bun.plugin({ setup(build) {
        build.onLoad({ filter: /otel-impl/ }, ({ path }) => { seen.push(path); throw new Error("stop here"); });
      } });
      const { initOtel } = await import(${JSON.stringify(resolve(import.meta.dir, "../index.ts"))});
      await initOtel(${JSON.stringify(role)});
      console.log(seen.length);`;
    const { OTEL_EXPORTER_OTLP_ENDPOINT: _, AGENT_FS_OTEL_CLI: __, ...env } = process.env;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      env: { ...env, ...vars },
      stdout: "pipe",
      stderr: "ignore",
    });
    return (await new Response(proc.stdout).text()).trim();
  };
  // The runs that expect 1 are the control: the hook does see the module when it loads.
  expect(
    await Promise.all([
      loaded("api"),
      loaded("api", { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }),
      loaded("cli", { AGENT_FS_OTEL_CLI: "1" }),
      loaded("cli", { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }),
      loaded("cli", { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, AGENT_FS_OTEL_CLI: "1" }),
    ]),
  ).toEqual(["0", "1", "0", "0", "1"]);
}, 30_000);

test("the first failed export logs one warning, without the collector key", async () => {
  using collector = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 401 }) });
  const script = `
    const { flushOtel, initOtel, shutdownOtel, withSpan } = await import(${JSON.stringify(resolve(import.meta.dir, "../otel.ts"))});
    await initOtel("api");
    for (let i = 0; i < 2; i++) {
      await withSpan("work", async () => {});
      await flushOtel();
    }
    await shutdownOtel();
    process.exit();`;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url.origin,
      OTEL_EXPORTER_OTLP_HEADERS: "x-collector-key=collector-secret-value",
      OTEL_LOG_LEVEL: "",
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  const log = await new Response(proc.stderr).text();
  expect(log.match(/\[OTel\] export failed \(401 /g)).toHaveLength(1);
  expect(log).not.toContain("collector-secret-value");
}, 30_000);

test("the CLI bundle imports OpenTelemetry only on demand", async () => {
  const { outputs } = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../../cli/src/index.ts")],
    target: "bun",
    packages: "external",
  });
  const bundle = await outputs[0]!.text();
  expect(bundle).toContain('import("@opentelemetry/sdk-node")');
  expect(bundle).not.toMatch(/from\s*"@opentelemetry\//);
}, 30_000);
