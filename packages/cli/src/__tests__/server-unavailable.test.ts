import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiClient } from "../api-client.js";

// A restarting server sits behind a proxy that answers 502 with no body, or
// drops the connection in the middle of a request.
const envNames = ["AGENT_FS_HOME", "AGENT_FS_API_URL", "AGENT_FS_API_KEY", "AGENT_FS_API_HEADERS"];
const saved = envNames.map((name) => process.env[name]);
const UNAVAILABLE = "agent-fs is unavailable (HTTP 502)";
let home: string;
let stop: () => void;
let sleep: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agent-fs-unavailable-"));
  process.env.AGENT_FS_HOME = home;
  process.env.AGENT_FS_API_KEY = "k";
  delete process.env.AGENT_FS_API_HEADERS;
  stop = () => {};
  sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
});
afterEach(() => {
  sleep.mockRestore();
  stop();
  envNames.forEach((name, i) => saved[i] === undefined ? delete process.env[name] : process.env[name] = saved[i]);
  rmSync(home, { recursive: true, force: true });
});

/** Answers with `answers` in turn, then repeats the last one. Returns the requests seen. */
function serve(...answers: (() => Response)[]): string[] {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen.push(`${req.method} ${await req.text()}`);
      return answers[Math.min(seen.length, answers.length) - 1]();
    },
  });
  stop = () => server.stop(true);
  process.env.AGENT_FS_API_URL = server.url.origin;
  return seen;
}
const empty = (status: number) => () => new Response(null, { status });
const ok = () => Response.json({ version: 7 });

const requests: [string, (client: ApiClient) => Promise<unknown>][] = [
  ["get", (c) => c.get("/auth/me")],
  ["cat", (c) => c.callOp("o", "cat", { path: "/a" })],
  ["append", (c) => c.callOp("o", "append", { path: "/a", content: "x" })],
  ["getRaw", (c) => c.getRaw("o", "d", "/a")],
  ["putRaw", (c) => c.putRaw("o", "d", "/a", new Uint8Array([1]))],
  ["events", (c) => c.getEvents("o", "d", new AbortController().signal)],
];

test.each(requests)("%s: an empty 502 says that the server is unavailable", async (_name, send) => {
  serve(empty(502));
  await expect(send(new ApiClient())).rejects.toThrow(UNAVAILABLE);
  process.env.AGENT_FS_API_HEADERS = JSON.stringify({ "X-Proxy": "secret" });
  await expect(send(new ApiClient())).rejects.toThrow(UNAVAILABLE);
});

test.each(requests)("%s: any other error without a body names the status", async (_name, send) => {
  serve(empty(500));
  await expect(send(new ApiClient())).rejects.toThrow("Unexpected response from daemon (500): empty");
});

test("a read is repeated until the server is back", async () => {
  const seen = serve(empty(502), empty(503), ok);
  await expect(new ApiClient().callOp("o", "stat", { path: "/a" })).resolves.toEqual({ version: 7 });
  expect(seen).toHaveLength(3);
  expect(sleep.mock.calls).toEqual([[1_000], [2_000]]);
});

test("a write is sent once when a proxy answers for the server", async () => {
  const seen = serve(empty(502), ok);
  await expect(new ApiClient().callOp("o", "append", { path: "/a", content: "x" })).rejects.toThrow(
    "The change may have been saved: check before you repeat it"
  );
  expect(seen).toHaveLength(1);
});

test("the API's own 503 keeps its message and is not repeated", async () => {
  const seen = serve(() => Response.json({ error: "STORAGE_UNAVAILABLE", message: "Storage is down" }, { status: 503 }));
  await expect(new ApiClient().get("/x")).rejects.toThrow("Storage is down");
  expect(seen).toHaveLength(1);
});

test.each([
  ["append", 1, "The change may have been saved: check before you repeat it"],
  ["cat", 3, "Cannot connect to agent-fs daemon"],
])("%s: connection lost after the request was sent, %d request(s)", async (op, expected, message) => {
  let seen = 0;
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      seen++;
      socket.destroy();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  stop = () => server.close();
  process.env.AGENT_FS_API_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await expect(new ApiClient().callOp("o", op, { path: "/a", content: "x" })).rejects.toThrow(message);
  expect(seen).toBe(expected);
});

test("auth whoami does not say 'Not logged in' while the server restarts", async () => {
  serve(empty(502));
  const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../index.ts"), "auth", "whoami"], {
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(stdout).toBe("");
  expect(stderr).toBe(`Error: ${UNAVAILABLE}. The server may be restarting: try again in a minute.\n`);
  expect(await proc.exited).toBe(1);
}, 15_000);
