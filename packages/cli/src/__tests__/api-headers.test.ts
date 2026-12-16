import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiClient } from "../api-client.js";

const header = "X-Example-Header";
const value = "example-header-value";
const headersEnv = "AGENT_FS_API_HEADERS";
const configEnv = ["AGENT_FS_HOME", "AGENT_FS_API_URL", "AGENT_FS_API_KEY", headersEnv];
let original: (string | undefined)[];
let home: string;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  original = configEnv.map((key) => process.env[key]);
  home = mkdtempSync(join(tmpdir(), "agent-fs-api-headers-"));
  process.env.AGENT_FS_HOME = home;
  process.env.AGENT_FS_API_KEY = "example-api-key";
  delete process.env[headersEnv];
});

afterEach(() => {
  server?.stop(true);
  server = undefined;
  configEnv.forEach((key, i) => {
    if (original[i] === undefined) delete process.env[key];
    else process.env[key] = original[i];
  });
  rmSync(home, { recursive: true, force: true });
});

function serve(fetch: (req: Request) => Response | Promise<Response>) {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  process.env.AGENT_FS_API_URL = server.url.origin;
}

const requests = [
  ["GET /json", (client: ApiClient) => client.get("/json")],
  ["GET /orgs/org/drives/drive/events", async (client: ApiClient) =>
    (await client.getEvents("org", "drive", new AbortController().signal)).text()],
  ["PUT /orgs/org/drives/drive/files/file/raw", (client: ApiClient) =>
    client.putRaw("org", "drive", "file", new Uint8Array([1]))],
  ["GET /orgs/org/drives/drive/files/file/raw", (client: ApiClient) =>
    client.getRaw("org", "drive", "file")],
] as const;

test("all API request paths send extra headers and keep CLI header priority", async () => {
  process.env[headersEnv] = JSON.stringify({
    [header]: value,
    aUtHoRiZaTiOn: "example-override",
    "Content-Type": "text/plain",
  });
  const seen: { request: string; header: string | null; auth: string | null; type: string | null }[] = [];
  serve((req) => {
    const path = new URL(req.url).pathname;
    seen.push({
      request: `${req.method} ${path}`,
      header: req.headers.get(header),
      auth: req.headers.get("Authorization"),
      type: req.headers.get("Content-Type"),
    });
    if (path.endsWith("/events")) {
      return new Response(": ping\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    if (path.endsWith("/raw") && req.method === "GET") return new Response(new Uint8Array([1]));
    return Response.json({ version: 1 });
  });
  const client = new ApiClient();
  await expect(requests[0][1](client)).resolves.toEqual({ version: 1 });
  await expect(requests[1][1](client)).resolves.toBe(": ping\n\n");
  await expect(requests[2][1](client)).resolves.toMatchObject({ version: 1 });
  await expect(requests[3][1](client)).resolves.toMatchObject({ bytes: new Uint8Array([1]) });
  expect(seen).toEqual(requests.map(([request], i) => ({
    request,
    header: value,
    auth: "Bearer example-api-key",
    type: ["application/json", "text/plain", "application/octet-stream", "text/plain"][i],
  })));
});

test.each([
  ["malformed JSON", `{"${header}":"${value}"`, "valid JSON"],
  ["a number", `{"${header}":42}`, "only string values"],
  ["a nested object", `{"${header}":{"secret":"${value}"}}`, "only string values"],
  ["an array", JSON.stringify([value]), "a JSON object"],
  ["null", "null", "a JSON object"],
  ["a control character", JSON.stringify({ [header]: `${value}\n` }), "invalid HTTP header"],
])("rejects %s in the environment before a request", async (_label, raw, detail) => {
  process.env[headersEnv] = raw;
  let received = 0;
  serve(() => {
    received++;
    return Response.json({});
  });
  const error = await new ApiClient().get("/json").catch((err: unknown) => err);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(`${headersEnv} `);
  expect((error as Error).message).toContain(detail);
  expect((error as Error).message).not.toContain(raw);
  expect((error as Error).message).not.toContain(value);
  expect(received).toBe(0);
});

test("config provides the headers and the environment replaces the whole map", async () => {
  writeFileSync(join(home, "config.json"), JSON.stringify({
    apiHeaders: { [header]: value, "X-Config-Only": "config-only" },
  }));
  serve((req) => Response.json([req.headers.get(header), req.headers.get("X-Config-Only")]));
  await expect(new ApiClient().get("/json")).resolves.toEqual([value, "config-only"]);
  process.env[headersEnv] = JSON.stringify({ [header]: "env-value" });
  await expect(new ApiClient().get("/json")).resolves.toEqual(["env-value", null]);
  process.env[headersEnv] = "{}";
  await expect(new ApiClient().get("/json")).resolves.toEqual([null, null]);
});

test("invalid saved header values fail with a safe error", async () => {
  writeFileSync(join(home, "config.json"), JSON.stringify({ apiHeaders: { [header]: [value] } }));
  await expect(new ApiClient().get("/json")).rejects.toThrow(/^apiHeaders must contain only string values$/);
});

test("proxy errors on all paths expose only the HTTP status", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  serve(() => new Response(value, {
    status: 403,
    statusText: value,
    headers: { [header]: value },
  }));
  const client = new ApiClient();
  for (const [, send] of requests) {
    await expect(send(client)).rejects.toThrow(/^Agent FS API request failed \(HTTP 403\)$/);
  }
});

test("proxy redirects stay on the configured API origin", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  let received = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      received++;
      return Response.json({});
    },
  });
  try {
    serve(() => Response.redirect(new URL("/redirect-target", other.url), 302));
    await expect(new ApiClient().get("/json")).rejects.toThrow(/HTTP 302/);
    expect(received).toBe(0);
  } finally {
    other.stop(true);
  }
});

test("config output and Bun fetch debugging omit the header value", async () => {
  serve(() => new Response(value, { status: 403 }));
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, "run", "packages/cli/src/index.ts", ...args], {
      env: { ...process.env, BUN_CONFIG_VERBOSE_FETCH: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    expect(stdout + stderr).not.toContain(value);
    return { stdout, stderr, code };
  };
  expect(await run("config", "set", "apiHeaders", JSON.stringify({ [header]: value })))
    .toMatchObject({ code: 0, stdout: "Set apiHeaders\n" });
  expect(await run("config", "get", `apiHeaders.${header}`))
    .toMatchObject({ code: 0, stdout: "[redacted]\n" });
  expect(JSON.parse((await run("config", "list")).stdout).apiHeaders).toBe("[redacted]");
  expect(await run("config", "set", "apiHeaders", JSON.stringify({ [header]: [value] })))
    .toMatchObject({ code: 1, stderr: "Error: apiHeaders must contain only string values\n" });
  expect(await run("auth", "whoami"))
    .toMatchObject({ code: 1, stderr: "Error: Agent FS API request failed (HTTP 403)\n" });
}, 30_000);
