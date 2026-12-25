import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Spawns `bun packages/cli/src/index.ts mcp` the way an MCP host would, from a
// project directory, and records which Authorization headers reach a loopback
// listener.
const CLI = resolve(import.meta.dir, "../../../cli/src/index.ts");
const STORED_KEY = "af_" + "0".repeat(64);
const HOST_KEY = "af_" + "1".repeat(64);

let seen: string[] = [];
let requests: Headers[] = [];
let stderr = "";
let server: ReturnType<typeof Bun.serve>;
let port: number;
let root: string;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seen.push(req.headers.get("authorization") ?? "");
      requests.push(new Headers(req.headers));
      return new Response("nope", { status: 500 });
    },
  });
  port = server.port!;
  root = mkdtempSync(join(tmpdir(), "agent-fs-mcp-proxy-"));
});

afterAll(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function runProxy(opts: {
  dotenv?: string;
  env?: Record<string, string>;
  apiUrl?: string;
  apiHeaders?: Record<string, string>;
}) {
  seen = [];
  requests = [];
  const dir = mkdtempSync(join(root, "case-"));
  const home = join(dir, "home");
  mkdirSync(home);
  // Stored key from `agent-fs auth register`, plus an optional stored apiUrl.
  writeFileSync(join(home, "config.json"), JSON.stringify({ apiUrl: opts.apiUrl, apiHeaders: opts.apiHeaders, auth: { apiKey: STORED_KEY } }));
  const project = join(dir, "project");
  mkdirSync(project);
  if (opts.dotenv) writeFileSync(join(project, ".env"), opts.dotenv);

  const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
    cwd: project,
    env: { PATH: process.env.PATH ?? "", HOME: dir, AGENT_FS_HOME: home, ...opts.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 15_000);
  [stderr] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return [...seen];
}

describe("stdio MCP proxy target", () => {
  test("host-set URL and key reach the server", async () => {
    const headers = await runProxy({
      env: { AGENT_FS_API_URL: `http://127.0.0.1:${port}`, AGENT_FS_API_KEY: HOST_KEY },
    });
    expect(headers).toContain(`Bearer ${HOST_KEY}`);
  }, 20_000);

  test("TRACEPARENT from the host goes to /mcp", async () => {
    const parent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    await runProxy({ apiUrl: `http://127.0.0.1:${port}`, env: { TRACEPARENT: parent } });
    expect(requests[0]!.get("traceparent")).toBe(parent);
  }, 20_000);

  test("stored apiUrl receives the stored key", async () => {
    const headers = await runProxy({ apiUrl: `http://127.0.0.1:${port}` });
    expect(headers).toContain(`Bearer ${STORED_KEY}`);
  }, 20_000);

  test("project .env AGENT_FS_API_URL does not receive the stored key", async () => {
    const headers = await runProxy({ dotenv: `AGENT_FS_API_URL=http://127.0.0.1:${port}\n` });
    expect(headers).not.toContain(`Bearer ${STORED_KEY}`);
  }, 20_000);

  test("project .env PORT does not receive the stored key", async () => {
    const headers = await runProxy({ dotenv: `PORT=${port}\n` });
    expect(headers).not.toContain(`Bearer ${STORED_KEY}`);
  }, 20_000);
});

describe("client headers", () => {
  const header = "X-Example-Header";
  const secret = "example-header-value";
  const stored = () => `http://127.0.0.1:${port}`;
  const sent = (name: string) => [...new Set(requests.map((headers) => headers.get(name)))];

  test("saved apiHeaders and AGENT_FS_SOURCE go to the server, next to the proxy's own headers", async () => {
    const auth = await runProxy({
      apiUrl: stored(),
      apiHeaders: { [header]: secret },
      env: { AGENT_FS_SOURCE: "task:1" },
    });
    expect(requests.length).toBeGreaterThan(0);
    expect(sent(header)).toEqual([secret]);
    expect(sent("X-Agent-FS-Source")).toEqual(["task:1"]);
    expect(sent("Content-Type")).toEqual(["application/json"]);
    expect(new Set(auth)).toEqual(new Set([`Bearer ${STORED_KEY}`]));
  }, 20_000);

  test("AGENT_FS_API_HEADERS replaces the saved map, and {} clears it", async () => {
    const saved = { apiUrl: stored(), apiHeaders: { [header]: secret, "X-Config-Only": "a" } };
    await runProxy({ ...saved, env: { AGENT_FS_API_HEADERS: JSON.stringify({ [header]: "env" }) } });
    expect([sent(header), sent("X-Config-Only")]).toEqual([["env"], [null]]);
    await runProxy({ ...saved, env: { AGENT_FS_API_HEADERS: "{}" } });
    expect([sent(header), sent("X-Config-Only")]).toEqual([[null], [null]]);
  }, 40_000);

  test("saved apiHeaders do not go to an AGENT_FS_API_URL, and the proxy says so", async () => {
    const target = { AGENT_FS_API_URL: stored(), AGENT_FS_API_KEY: HOST_KEY };
    const apiHeaders = { [header]: secret };
    await runProxy({ apiHeaders, dotenv: Object.entries(target).map(([k, v]) => `${k}=${v}\n`).join("") });
    expect(requests.length).toBeGreaterThan(0);
    expect(sent(header)).toEqual([null]);
    expect(stderr).toContain("the saved apiHeaders are not sent to AGENT_FS_API_URL");
    expect(stderr).not.toContain(secret);
    await runProxy({ apiHeaders, env: { ...target, AGENT_FS_API_HEADERS: JSON.stringify({ [header]: "env" }) } });
    expect(sent(header)).toEqual(["env"]);
    expect(stderr).not.toContain("the saved apiHeaders");
  }, 40_000);

  test("refuses a reserved or invalid header before a request", async () => {
    await runProxy({ apiUrl: stored(), apiHeaders: { authorization: secret } });
    expect(stderr).toBe('Error: apiHeaders cannot set the reserved header "authorization"\n');
    expect(requests).toEqual([]);
    await runProxy({ apiUrl: stored(), env: { AGENT_FS_API_HEADERS: `{"${header}":"${secret}"` } });
    expect(stderr).toBe("Error: AGENT_FS_API_HEADERS must be valid JSON\n");
    expect(requests).toEqual([]);
  }, 40_000);
});
