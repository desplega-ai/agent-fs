import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Runs `agent-fs mcp` the way an MCP host does, against a stand-in for the server.
const CLI = resolve(import.meta.dir, "../../../cli/src/index.ts");
const KEY = "af_" + "2".repeat(64);

let server: ReturnType<typeof Bun.serve> | undefined;
let proxy: ReturnType<typeof start> | undefined;
afterEach(() => {
  proxy?.proc.kill();
  server?.stop(true);
});

type Seen = { method: string; auth: string | null; body: any };
function serve(answer: (body: any) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = req.method === "POST" ? await req.json() : null;
      seen.push({ method: req.method, auth: req.headers.get("authorization"), body });
      return answer(body);
    },
  });
  return seen;
}

function start(env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
    env: {
      PATH: process.env.PATH ?? "",
      AGENT_FS_HOME: join(tmpdir(), "agent-fs-proxy-test-none"),
      AGENT_FS_API_URL: `http://127.0.0.1:${server!.port}`,
      AGENT_FS_API_KEY: KEY,
      ...env,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const lines = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  return {
    proc,
    send: (message: object) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"),
    async next(): Promise<any> {
      while (!buffered.includes("\n")) {
        const { value, done } = await lines.read();
        if (done) throw new Error("proxy closed stdout");
        buffered += value;
      }
      const end = buffered.indexOf("\n");
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      return JSON.parse(line);
    },
  };
}

test("passes requests and answers through as they are, and exits with its host", async () => {
  const seen = serve((body) => Response.json({ jsonrpc: "2.0", id: body.id, result: { echo: body.method, extra: [1] } }));
  proxy = start();
  proxy.send({ id: "a", method: "initialize", params: { protocolVersion: "2025-06-18" } });
  expect(await proxy.next()).toEqual({ jsonrpc: "2.0", id: "a", result: { echo: "initialize", extra: [1] } });
  proxy.send({ method: "notifications/initialized" });
  proxy.send({ id: 7, method: "tools/call", params: { name: "cat", arguments: { path: "/a" } } });
  expect(await proxy.next()).toEqual({ jsonrpc: "2.0", id: 7, result: { echo: "tools/call", extra: [1] } });

  // The host is gone: nothing may keep the proxy running.
  proxy.proc.stdin.end();
  expect(await proxy.proc.exited).toBe(0);

  // No handshake, notification or event stream of its own: only the start-up check.
  expect(seen.map((r) => `${r.method} ${r.body?.method}`).sort()).toEqual([
    "POST initialize",
    "POST ping",
    "POST tools/call",
  ]);
  expect(seen.find((r) => r.body.id === 7)!.body.params).toEqual({ name: "cat", arguments: { path: "/a" } });
  expect(new Set(seen.map((r) => r.auth))).toEqual(new Set([`Bearer ${KEY}`]));
}, 20_000);

test("a refused request becomes an error for that request, and the next one still works", async () => {
  serve((body) =>
    body.method === "tools/list"
      ? Response.json({ error: "RATE_LIMITED", message: "Too many requests" }, { status: 429 })
      : Response.json({ jsonrpc: "2.0", id: body.id, result: {} })
  );
  proxy = start();
  proxy.send({ id: 1, method: "tools/list" });
  const refused = await proxy.next();
  expect(refused).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: 429 } });
  expect(refused.error.message).toContain("Too many requests");
  proxy.send({ id: 2, method: "ping" });
  expect(await proxy.next()).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
}, 20_000);

test("exits with a message when the server refuses the key", async () => {
  serve(() => Response.json({ error: "UNAUTHORIZED" }, { status: 401 }));
  proxy = start();
  expect(await proxy.proc.exited).toBe(1);
  expect(await new Response(proxy.proc.stderr).text()).toContain("Cannot connect to agent-fs at");
}, 20_000);

test("an answer that is not for the request becomes an error, and the start-up check fails on it", async () => {
  serve(async (body) => {
    // Let the host's request go first, so that it gets its error before the proxy exits.
    if (body.method === "ping") await Bun.sleep(500);
    return Response.json({ status: "ok" });
  });
  proxy = start();
  proxy.send({ id: 1, method: "tools/list" });
  expect(await proxy.next()).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32603 } });
  expect(await proxy.proc.exited).toBe(1);
}, 20_000);

test("a cancelled request gets no answer", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  serve(async (body) => {
    if (body.id === "slow") await held;
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
  });
  proxy = start();
  proxy.send({ id: "slow", method: "tools/call" });
  proxy.send({ method: "notifications/cancelled", params: { requestId: "slow" } });
  proxy.send({ id: "next", method: "ping" });
  expect((await proxy.next()).id).toBe("next");
  release();
  proxy.proc.stdin.end();
  expect(await proxy.proc.exited).toBe(0);
  await expect(proxy.next()).rejects.toThrow("proxy closed stdout");
}, 20_000);

test("with extra headers, follows no redirect and shows no header value that the server repeats", async () => {
  // One word: the JSON parse error quotes the first word of a body.
  const value = "exampleHeaderValue";
  const bad: Record<string, () => Response> = {
    "tools/list": () => new Response(value, { status: 403 }),
    "prompts/list": () => new Response(value),
    "resources/list": () => Response.redirect(new URL("/redirected", server!.url).href, 307),
  };
  const seen = serve((body) => bad[body.method]?.() ?? Response.json({ jsonrpc: "2.0", id: body.id, result: {} }));
  proxy = start({ AGENT_FS_API_HEADERS: JSON.stringify({ "X-Example-Header": value }), BUN_CONFIG_VERBOSE_FETCH: "1" });
  const errors: string[] = [];
  for (const method of Object.keys(bad)) {
    proxy.send({ id: method, method });
    errors.push((await proxy.next()).error.message);
  }
  expect([errors[0], errors[2]]).toEqual(["agent-fs answered HTTP 403", "agent-fs answered HTTP 307"]);
  proxy.proc.stdin.end();
  expect(await proxy.proc.exited).toBe(0);
  expect(errors.join() + (await new Response(proxy.proc.stderr).text())).not.toContain(value);
  // The start-up check and one request per method.
  expect(seen.length).toBe(4);
}, 20_000);

test("does not load all of core", () => {
  const source = readFileSync(resolve(import.meta.dir, "../index.ts"), "utf-8");
  const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(source).map((i) => i.path);
  expect(imports).toContain("@/core/config.js");
  expect(imports).not.toContain("@/core");
});
