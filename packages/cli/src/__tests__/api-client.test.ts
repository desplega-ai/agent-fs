import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { resolve } from "node:path";
import { createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { createApp } from "../../../server/src/app.js";
// We test ApiClient by pointing it at a real in-memory Hono server.
let server: ReturnType<typeof Bun.serve>;
let port = 0;
let apiKey: string;
let orgId: string;
let driveId: string;

beforeAll(async () => {
  const db = createTestDb();
  const s3 = new MockS3Client();
  const app = createApp(db, s3 as any);

  // Start on a random port
  server = Bun.serve({
    port: 0,
    fetch: app.fetch,
  });
  port = server.port!;

  // Register a user to get an API key
  const res = await fetch(`http://localhost:${port}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "cli-test@example.com" }),
  });
  const body = await res.json();
  apiKey = body.apiKey;
  orgId = body.orgId;

  const me = await fetch(`http://localhost:${port}/auth/me`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const meBody = await me.json();
  driveId = meBody.defaultDriveId;

  // Set env vars so ApiClient picks them up
  process.env.AGENT_FS_API_URL = `http://localhost:${port}`;
  process.env.AGENT_FS_API_KEY = apiKey;
});

afterAll(() => {
  server?.stop();
  delete process.env.AGENT_FS_API_URL;
  delete process.env.AGENT_FS_API_KEY;
});

describe("ApiClient", () => {
  // Dynamic import so env vars are set before constructor runs
  async function makeClient() {
    const { ApiClient } = await import("../api-client.js");
    return new ApiClient();
  }

  test("get() fetches data", async () => {
    const client = await makeClient();
    const result = await client.get("/orgs");
    expect(result.orgs).toBeDefined();
    expect(result.orgs.length).toBeGreaterThan(0);
  });

  test("post() sends data", async () => {
    const client = await makeClient();
    const result = await client.post("/orgs", { name: "cli-test-org" });
    expect(result.name).toBe("cli-test-org");
  });

  test("callOp() dispatches operation", async () => {
    const client = await makeClient();

    // Write a file
    const writeResult = await client.callOp(orgId, "write", {
      path: "/cli-test.txt",
      content: "Hello from CLI",
    });
    expect(writeResult.version).toBe(1);

    // Read it back
    const catResult = await client.callOp(orgId, "cat", {
      path: "/cli-test.txt",
    });
    expect(catResult.content).toBe("Hello from CLI");
  });

  test("putRaw() and getRaw() preserve binary bytes", async () => {
    const client = await makeClient();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]);

    const put = await client.putRaw(orgId, driveId, "/cli-binary.png", bytes);
    expect(put.path).toBe("/cli-binary.png");
    expect(put.size).toBe(bytes.byteLength);
    expect(put.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const get = await client.getRaw(orgId, driveId, "/cli-binary.png");
    expect(Array.from(get.bytes)).toEqual(Array.from(bytes));
    expect(get.contentType).toBe("image/png");
    expect(get.version).toBe(1);
    expect(get.contentHash).toBe(put.contentHash);
  });

  test("putRaw() and getRaw() round-trip names with #, ? and spaces", async () => {
    const client = await makeClient();
    const path = "/notes/a#1 what?.md";
    await client.putRaw(orgId, driveId, path, new TextEncoder().encode("hash"));
    const get = await client.getRaw(orgId, driveId, path);
    expect(new TextDecoder().decode(get.bytes)).toBe("hash");
    const ls = await client.callOp(orgId, "ls", { driveId, path: "/notes" });
    expect(ls.entries.map((e: any) => e.name)).toContain("a#1 what?.md");
  });

  test("putRaw() keeps markdown link warnings from the server", async () => {
    const client = await makeClient();

    const put = await client.putRaw(
      orgId,
      driveId,
      "/reports/cli-links.md",
      new TextEncoder().encode("![x](reports/missing.png)\n")
    );
    expect(put.warnings?.map((w) => w.resolvedPath)).toEqual(["/reports/reports/missing.png"]);

    const clean = await client.putRaw(orgId, driveId, "/cli-plain.md", new TextEncoder().encode("no links"));
    expect("warnings" in clean).toBe(false);
  });

  test("putRaw() with a non-ASCII message does not throw and round-trips", async () => {
    // Headers.set() throws on a raw non-Latin-1 value (e.g. an em dash);
    // putRaw() must percent-encode the message before setting the header.
    const client = await makeClient();
    const message = "v2 — fix (café)";

    await client.putRaw(orgId, driveId, "/cli-message.txt", new TextEncoder().encode("body"), {
      message,
    });

    const logResult = await client.callOp(orgId, "log", { path: "/cli-message.txt" });
    expect(logResult.versions[0].message).toBe(message);
  });

  test("AGENT_FS_SOURCE goes with every request, and a bad value is left out", async () => {
    const seen: (string | null)[] = [];
    const proxy = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push(req.headers.get("X-Agent-FS-Source"));
        const { pathname, search } = new URL(req.url);
        return fetch(`http://localhost:${port}${pathname}${search}`, req);
      },
    });
    process.env.AGENT_FS_API_URL = `http://localhost:${proxy.port}`;
    try {
      const client = await makeClient();
      process.env.AGENT_FS_SOURCE = "task:1";
      await client.callOp(orgId, "write", { path: "/source.txt", content: "a" });
      await client.putRaw(orgId, driveId, "/source.bin", new Uint8Array([1]));
      process.env.AGENT_FS_SOURCE = "line\nbreak";
      await client.get("/orgs");
      delete process.env.AGENT_FS_SOURCE;
      await client.get("/orgs");
      expect(seen).toEqual(["task:1", "task:1", null, null]);
    } finally {
      delete process.env.AGENT_FS_SOURCE;
      process.env.AGENT_FS_API_URL = `http://localhost:${port}`;
      proxy.stop(true);
    }
  });

  test("TRACEPARENT and TRACESTATE go with every request, over a configured header", async () => {
    const seen: (string | null)[][] = [];
    const proxy = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push([req.headers.get("traceparent"), req.headers.get("tracestate")]);
        const { pathname, search } = new URL(req.url);
        return fetch(`http://localhost:${port}${pathname}${search}`, req);
      },
    });
    const parent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const { TRACEPARENT, TRACESTATE, OTEL_EXPORTER_OTLP_ENDPOINT } = process.env;
    const saved = { TRACEPARENT, TRACESTATE, OTEL_EXPORTER_OTLP_ENDPOINT };
    // The endpoint alone starts no span in the CLI, so the caller's own context goes out.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:9";
    process.env.AGENT_FS_API_URL = `http://localhost:${proxy.port}`;
    process.env.AGENT_FS_API_HEADERS = JSON.stringify({ traceparent: "stale" });
    try {
      const client = await makeClient();
      process.env.TRACEPARENT = parent;
      process.env.TRACESTATE = "vendor=value";
      await client.callOp(orgId, "ls", {});
      await client.putRaw(orgId, driveId, "/traced.bin", new Uint8Array([1]));
      expect(seen).toEqual([[parent, "vendor=value"], [parent, "vendor=value"]]);
      delete process.env.AGENT_FS_API_HEADERS;
      process.env.TRACEPARENT = "not a context";
      await (await makeClient()).get("/orgs");
      expect(seen[2]).toEqual([null, null]);
    } finally {
      delete process.env.AGENT_FS_API_HEADERS;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      process.env.AGENT_FS_API_URL = `http://localhost:${port}`;
      proxy.stop(true);
    }
  });

  test("a collector that never answers costs one bounded wait and hides no error", async () => {
    const collector = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    const api = Bun.serve({ port: 0, fetch: () => Response.json({ message: "No such file" }, { status: 404 }) });
    const script = `
      import { ApiClient } from ${JSON.stringify(resolve(import.meta.dir, "../api-client.ts"))};
      const client = new ApiClient();
      const calls = [];
      for (let i = 0; i < 2; i++) {
        const start = performance.now();
        const message = await client.get("/x").catch((err) => err.message);
        calls.push({ message, ms: performance.now() - start });
      }
      console.log(JSON.stringify(calls));
      process.exit();
    `;
    try {
      const child = Bun.spawn([process.execPath, "-e", script], {
        env: {
          ...process.env,
          AGENT_FS_API_URL: api.url.origin,
          AGENT_FS_HTTP_TIMEOUT_MS: "1000",
          OTEL_EXPORTER_OTLP_ENDPOINT: collector.url.origin,
          AGENT_FS_OTEL_CLI: "1",
        },
        stderr: "inherit",
      });
      const calls = JSON.parse(await new Response(child.stdout).text());
      expect(calls.map((call: any) => call.message)).toEqual(["No such file", "No such file"]);
      expect(calls[0].ms).toBeGreaterThan(1_400);
      expect(calls[1].ms).toBeLessThan(1_000);
    } finally {
      collector.stop(true);
      api.stop(true);
    }
  }, 30_000);

  test("setApiKey() changes auth", async () => {
    const client = await makeClient();
    client.setApiKey("af_invalid_key");

    // Should fail with auth error
    await expect(client.get("/orgs")).rejects.toThrow();
  });

  test("connection error gives helpful message", async () => {
    process.env.AGENT_FS_API_URL = "http://localhost:1"; // Nothing running
    const client = await makeClient();

    await expect(client.get("/health")).rejects.toThrow(/Cannot connect/);

    // Restore
    process.env.AGENT_FS_API_URL = `http://localhost:${port}`;
  });

  test("server error includes message from response", async () => {
    const client = await makeClient();

    await expect(
      client.callOp(orgId, "cat", { path: "/nonexistent.txt" })
    ).rejects.toThrow(/not found|NoSuchKey/i);
  });
});
