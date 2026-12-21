import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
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

async function runCli(...args: string[]) {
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

test("all API request paths send extra headers and the API key", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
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
    type: ["application/json", null, "application/octet-stream", null][i],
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

test.each([
  "aUtHoRiZaTiOn", "Content-Type", "aCCePt", "IF-MATCH", "X-Agent-FS-Message",
  "rAnGe", "If-Range", "IF-NONE-MATCH", "If-Modified-Since", "if-unmodified-since",
])(
  "refuses the reserved header %s from the environment and config",
  async (name) => {
    const map = { [name]: value };
    let received = 0;
    serve(() => {
      received++;
      return Response.json({});
    });
    process.env[headersEnv] = JSON.stringify(map);
    await expect(new ApiClient().get("/json")).rejects.toThrow(
      `${headersEnv} cannot set the reserved header "${name}"`,
    );
    delete process.env[headersEnv];
    writeFileSync(join(home, "config.json"), JSON.stringify({ apiHeaders: map }));
    await expect(new ApiClient().get("/json")).rejects.toThrow(
      `apiHeaders cannot set the reserved header "${name}"`,
    );
    expect(received).toBe(0);
  },
);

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

test("blank environment headers use the saved map", async () => {
  writeFileSync(join(home, "config.json"), JSON.stringify({ apiHeaders: { [header]: value } }));
  serve((req) => Response.json(req.headers.get(header)));
  for (const raw of ["", "  "]) {
    process.env[headersEnv] = raw;
    await expect(new ApiClient().get("/json")).resolves.toBe(value);
  }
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
    await expect(new ApiClient().get("/json")).rejects.toThrow(/HTTP 302.*Check the API URL and proxy credentials/);
    expect(received).toBe(0);
  } finally {
    other.stop(true);
  }
});

test("config output and Bun fetch debugging omit the header value", async () => {
  serve(() => new Response(value, { status: 403 }));
  expect(await runCli("config", "set", "apiHeaders", JSON.stringify({ [header]: value })))
    .toMatchObject({ code: 0, stdout: "Set apiHeaders\n" });
  expect(await runCli("config", "get", `apiHeaders.${header}`))
    .toMatchObject({ code: 0, stdout: "[redacted]\n" });
  expect(JSON.parse((await runCli("config", "list")).stdout).apiHeaders).toBe("[redacted]");
  expect(await runCli("config", "set", "apiHeaders", JSON.stringify({ [header]: [value] })))
    .toMatchObject({ code: 1, stderr: "Error: apiHeaders must contain only string values\n" });
  expect(await runCli("auth", "whoami"))
    .toMatchObject({ code: 1, stderr: "Error: Agent FS API request failed (HTTP 403)\n" });
}, 30_000);


const org = "00000000-0000-4000-8000-000000000001";
const drive = "00000000-0000-4000-8000-000000000002";
const contextFlags = ["--org", org, "--drive", drive];

test("cat and download show the missing file path with extra headers", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  serve(() => Response.json({ error: "NOT_FOUND", message: "File not found: /missing.txt", suggestion: value }, { status: 404 }));
  for (const [command, path] of [["cat", "/missing.txt"], ["download", "//missing.txt"]]) {
    expect(await runCli(...contextFlags, command, path))
      .toMatchObject({ code: 1, stderr: "Error: File not found: /missing.txt\n" });
  }
});

test("cat and tail show the folder message and an ls hint with extra headers", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  serve(async (req) => {
    const { path } = await req.json() as { path: string };
    const dir = path.replace(/\/$/, "");
    return Response.json({ error: "VALIDATION_ERROR", message: `Path is a directory: ${dir}`, suggestion: value }, { status: 400 });
  });
  for (const command of ["cat", "tail"]) {
    expect(await runCli(...contextFlags, command, "/team notes/"))
      .toMatchObject({
        code: 1,
        stderr: "Error: Path is a directory: /team notes\n  Suggestion: Use `agent-fs ls '/team notes'` to list its contents\n",
      });
  }
});

test("a validation message for another path stays hidden with extra headers", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  serve(() => Response.json({ error: "VALIDATION_ERROR", message: "Path is a directory: /other" }, { status: 400 }));
  expect(await runCli(...contextFlags, "cat", "/notes"))
    .toMatchObject({ code: 1, stderr: "Error: Agent FS API request failed (HTTP 400): VALIDATION_ERROR\n" });
});

test("write shows the version conflict and a safe suggestion with extra headers", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  serve(() => Response.json({
    error: "EDIT_CONFLICT",
    message: "Expected version 2 but file is at version 3",
    suggestion: value,
  }, { status: 409 }));
  expect(await runCli(...contextFlags, "write", "/file.txt", "--content", "hello", "--expected-version", "2"))
    .toMatchObject({
      code: 1,
      stderr: "Error: Expected version 2 but file is at version 3\n  Suggestion: Re-read the file to get the current version and retry\n",
    });
});

test("JSON proxy text stays hidden and recognized API codes keep their status", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  serve(() => Response.json({ error: "EDIT_CONFLICT", message: value, suggestion: value }, { status: 409 }));
  const error = await new ApiClient().putRaw(org, drive, "file", new Uint8Array(1)).catch((err) => err);
  expect(error).toMatchObject({ code: "EDIT_CONFLICT", status: 409 });
  expect(error.message).toBe("Agent FS API request failed (HTTP 409): EDIT_CONFLICT");
});

test("cat reports a missing drive with extra headers", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  serve((req) => new URL(req.url).pathname.endsWith("/ops")
    ? Response.json({ error: "NOT_FOUND", message: "Drive not found in org: nope" }, { status: 404 })
    : Response.json({ drives: [] }));
  expect(await runCli("--org", org, "--drive", "nope", "cat", "/file.txt"))
    .toMatchObject({ code: 1, stderr: "Error: Drive not found in org: nope\n" });
});

test("multipart init falls back only for UNSUPPORTED_OPERATION", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  const file = join(home, "large.bin");
  const fd = openSync(file, "w");
  try {
    ftruncateSync(fd, 101 * 1024 * 1024);
  } finally {
    closeSync(fd);
  }
  let rawPuts = 0;
  let unsupported = false;
  serve(async (req) => {
    if (req.method === "PUT") {
      rawPuts++;
      await req.arrayBuffer();
      return Response.json({ version: 1 });
    }
    return unsupported
      ? Response.json({ error: "UNSUPPORTED_OPERATION", message: value }, { status: 422 })
      : new Response(value, { status: 422 });
  });
  expect(await runCli(...contextFlags, "write", "/large.bin", "--file", file))
    .toMatchObject({ code: 1, stderr: "Error: Agent FS API request failed (HTTP 422)\n" });
  expect(rawPuts).toBe(0);
  unsupported = true;
  expect((await runCli(...contextFlags, "write", "/large.bin", "--file", file)).code).toBe(0);
  expect(rawPuts).toBe(1);
}, 30_000);


test("NFS mount checks the headers before it serves or installs with pinned IDs", async () => {
  let received = 0;
  serve(() => {
    received++;
    return Response.json({});
  });
  const ids = ["--org", "00000000-0000-4000-8000-000000000001", "--drive", "00000000-0000-4000-8000-000000000002"];
  const config = join(home, "config.json");
  for (const mode of ["--serve-only", "--install"]) {
    const args = [...ids, "mount", join(home, "mnt"), mode, "--port", "0"];
    process.env[headersEnv] = "bad-json";
    expect(await runCli(...args)).toMatchObject({ code: 1, stderr: `Error: ${headersEnv} must be valid JSON\n` });
    delete process.env[headersEnv];
    writeFileSync(config, JSON.stringify({ apiHeaders: { Range: value } }));
    expect(await runCli(...args)).toMatchObject({ code: 1, stderr: 'Error: apiHeaders cannot set the reserved header "Range"\n' });
    rmSync(config);
  }
  expect(received).toBe(0);
}, 30_000);

test.skipIf(process.platform !== "linux")("remote FUSE rejects effective extra headers from either source", async () => {
  delete process.env.AGENT_FS_API_URL;
  const mountpoint = mkdtempSync(join(home, "mount-"));
  const config = join(home, "config.json");
  const args = ["mount", mountpoint, "--remote"];
  const stderr = "Error: Remote FUSE mounts do not support extra API headers. Use mount --serve-only for NFS.\n";

  process.env[headersEnv] = JSON.stringify({ [header]: value });
  expect(await runCli(...args)).toMatchObject({ code: 1, stderr });
  delete process.env[headersEnv];
  writeFileSync(config, JSON.stringify({ apiHeaders: { [header]: value } }));
  expect(await runCli(...args)).toMatchObject({ code: 1, stderr });

  process.env[headersEnv] = "{}";
  expect(await runCli(...args)).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("--remote requires both an API URL and an API key."),
  });
});


test("cat uses the Error prefix when the account lookup fails", async () => {
  process.env[headersEnv] = JSON.stringify({ [header]: value });
  const envKey = "AGENT_FS_DEFAULT_ORG_ID";
  const saved = process.env[envKey];
  delete process.env[envKey];
  try {
    serve(() => new Response(value, { status: 403 }));
    expect(await runCli("cat", "/file.txt"))
      .toMatchObject({ code: 1, stderr: "Error: Agent FS API request failed (HTTP 403)\n" });
  } finally {
    if (saved !== undefined) process.env[envKey] = saved;
  }
});

test("invalid config reports its path without printing its text", async () => {
  const path = join(home, "config.json");
  writeFileSync(path, `{"apiHeaders":"${value}"`);
  expect(await runCli("config", "list"))
    .toMatchObject({ code: 1, stderr: `Error: ${path} must be valid JSON\n` });
});
