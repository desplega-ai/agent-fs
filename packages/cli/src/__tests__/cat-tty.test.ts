import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `cat` pages at the server's default and numbers the lines for a person at a
// terminal. A pipe gets the whole file, byte for byte.
const home = mkdtempSync(join(tmpdir(), "agent-fs-cat-tty-"));
let bodies: any[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    bodies.push(await req.json());
    return Response.json({ content: "alpha\nbeta", totalLines: 2, truncated: false });
  },
});
const argv = [process.execPath, "run", join(import.meta.dir, "../index.ts"), "cat", "/notes.md"];
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_FS_"))),
  AGENT_FS_HOME: home,
  AGENT_FS_API_URL: server.url.origin,
  AGENT_FS_API_KEY: "k",
  AGENT_FS_DEFAULT_ORG_ID: "11111111-1111-4111-8111-111111111111",
};
beforeEach(() => {
  bodies = [];
});
afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

test("cat to a pipe asks for every line and prints the stored bytes", async () => {
  const proc = Bun.spawn(argv, { env, stdout: "pipe", stderr: "inherit" });
  expect(await new Response(proc.stdout).text()).toBe("alpha\nbeta");
  expect(await proc.exited).toBe(0);
  expect(bodies).toEqual([{ op: "cat", path: "/notes.md", limit: Number.MAX_SAFE_INTEGER }]);
});

test("cat to a terminal keeps the server's line limit and numbers the lines", async () => {
  let screen = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(argv, { env, terminal: { cols: 80, rows: 24, data: (_terminal, data) => void (screen += decoder.decode(data)) } });
  expect(await proc.exited).toBe(0);
  proc.terminal!.close();
  expect(bodies).toEqual([{ op: "cat", path: "/notes.md" }]);
  expect(screen).toMatch(/1\s+.*alpha\r?\n\s*2\s+.*beta/);
});
