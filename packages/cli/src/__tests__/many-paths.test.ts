import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "agent-fs-many-paths-"));
const files: Record<string, string> = { "/a.md": "alpha\n", "/b.md": "beta, no newline", "/docs/a.md": "other" };
let requests: string[] = [];
let active = 0;
let mostActive = 0;
/** How many requests had started when the slow first one was answered. */
let startedDuringFirst = 0;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const raw = /\/files\/(.*)\/raw$/.exec(new URL(req.url).pathname);
    const body: any = raw ? { op: "raw", path: `/${raw[1]}` } : await req.json();
    const path: string = body.path ?? "/";
    const number = requests.push(`${body.op} ${path}`);
    mostActive = Math.max(mostActive, ++active);
    // The first request takes the longest, so answers do not come back in argv order.
    await Bun.sleep(number === 1 ? 100 : 5);
    if (number === 1) startedDuringFirst = requests.length;
    active--;
    if (body.op === "ls") {
      return Response.json({ entries: [{ name: `in ${path}`, type: "file", size: 1, modifiedAt: "2026-01-02T03:04:05Z" }] });
    }
    const content = path.startsWith("/n") ? path : files[path];
    if (content === undefined) return Response.json({ error: "NOT_FOUND", message: "File not found" }, { status: 404 });
    if (raw) return new Response(content, { headers: { "Content-Type": "text/plain", "X-Agent-FS-Version": "3" } });
    if (body.offset) return Response.json({ content: `from line ${body.offset}`, totalLines: 9, truncated: false });
    if (body.op === "stat") return Response.json({ path, size: content.length });
    return Response.json({ content: body.limit === 1 ? content.trimEnd() : content, totalLines: 2, truncated: body.limit === 1 });
  },
});
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_FS_"))),
  AGENT_FS_HOME: home,
  AGENT_FS_API_URL: server.url.origin,
  AGENT_FS_API_KEY: "k",
  AGENT_FS_DEFAULT_ORG_ID: "org",
  AGENT_FS_DEFAULT_DRIVE_ID: "drive",
};
const cli = [process.execPath, "run", join(import.meta.dir, "../index.ts")];

async function run(...args: string[]) {
  const proc = Bun.spawn([...cli, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { stdout, stderr, exitCode: await proc.exited };
}
async function shell(script: string, args: string[]) {
  const proc = Bun.spawn(["sh", "-c", script, "sh", ...cli, ...args], { env, stdout: "pipe", stderr: "ignore" });
  return new Response(proc.stdout).text();
}
/** stdout and stderr on one pipe, as an agent's shell tool reads them. */
const runMerged = (...args: string[]) => shell('exec "$@" 2>&1', args);
/** What the terminal shows. */
async function runInTerminal(...args: string[]) {
  let screen = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn([...cli, ...args], {
    env,
    terminal: { cols: 80, rows: 24, data: (_terminal, data) => void (screen += decoder.decode(data)) },
  });
  expect(await proc.exited).toBe(0);
  proc.terminal!.close();
  return screen;
}

beforeEach(() => {
  requests = [];
  mostActive = 0;
});
afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

describe("cat, ls and stat", () => {
  test("one path prints no header and no array", async () => {
    expect(await run("cat", "/b.md")).toEqual({ stdout: "beta, no newline", stderr: "", exitCode: 0 });
    expect(await run("stat", "/a.md", "--json")).toEqual({ stdout: '{\n  "path": "/a.md",\n  "size": 6\n}\n', stderr: "", exitCode: 0 });
    expect(await run("cat", "/gone.md")).toEqual({ stdout: "", stderr: "Error: File not found\n", exitCode: 1 });
    expect((await run("ls")).stdout).toMatch(/^NAME .*\nin \/ .*\n$/);
    expect(await run("cat", "/a.md", "--limit", "1")).toEqual({
      stdout: "alpha",
      stderr: "truncated: showing 1 of 2 lines (use --limit)\n",
      exitCode: 0,
    });
    expect(requests).toEqual(["cat /b.md", "stat /a.md", "cat /gone.md", "ls /", "cat /a.md"]);
  });

  test("several paths print in argv order, each one after its header", async () => {
    expect(await run("cat", "/b.md", "/a.md", "/docs/a.md")).toEqual({
      stdout: "==> /b.md <==\nbeta, no newline\n\n==> /a.md <==\nalpha\n\n==> /docs/a.md <==\nother\n",
      stderr: "",
      exitCode: 0,
    });
    expect((await run("ls", "/x", "/y")).stdout).toMatch(/^==> \/x <==\nNAME .*\nin \/x .*\n\n==> \/y <==\nNAME .*\nin \/y .*\n$/);
  });

  test("a path that fails is named on its own line, the others still print, and the exit code is 1", async () => {
    expect(await runMerged("cat", "/b.md", "/gone.md", "/a.md")).toBe(
      "==> /b.md <==\nbeta, no newline\nError: /gone.md: File not found\n\n==> /a.md <==\nalpha\n"
    );
    expect(await run("cat", "/a.md", "/gone.md", "/b.md")).toMatchObject({ stderr: "Error: /gone.md: File not found\n", exitCode: 1 });
  });

  test("the truncation note comes after the header of its file", async () => {
    expect(await runMerged("cat", "/a.md", "/b.md", "--limit", "1")).toBe(
      "==> /a.md <==\n/a.md: truncated: showing 1 of 2 lines (use --limit)\nalpha\n\n" +
        "==> /b.md <==\n/b.md: truncated: showing 1 of 2 lines (use --limit)\nbeta, no newline\n"
    );
  });

  test("--json is one array with a row for every path, also for one that failed", async () => {
    const { stdout, stderr, exitCode } = await run("stat", "/a.md", "/gone.md", "/b.md", "--json");
    expect(JSON.parse(stdout)).toEqual([
      { path: "/a.md", size: 6 },
      { path: "/gone.md", error: "File not found" },
      { path: "/b.md", size: 16 },
    ]);
    expect(stderr).toBe("Error: /gone.md: File not found\n");
    expect(exitCode).toBe(1);
  });

  test("the options hold for every path", async () => {
    expect((await run("cat", "/a.md", "/b.md", "--offset", "7")).stdout).toBe("==> /a.md <==\nfrom line 7\n\n==> /b.md <==\nfrom line 7\n");
  });

  test("a terminal gets the header and the numbered lines of each file, and with --raw only the lines", async () => {
    expect(await runInTerminal("cat", "/a.md", "/b.md")).toMatch(/==> \/a\.md <==\r?\n.*1.*alpha\r?\n\r?\n==> \/b\.md <==\r?\n.*1.*beta/);
    expect(await runInTerminal("cat", "/a.md", "/b.md", "--raw")).toMatch(/==> \/a\.md <==\r?\nalpha\r?\n\r?\n==> \/b\.md <==\r?\nbeta/);
  });

  test("at most 5 requests run at a time, and they do not run ahead of a slow path", async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `/n${i}`);
    const { stdout } = await run("cat", ...paths, "--json");
    expect(JSON.parse(stdout).map((row: any) => row.content)).toEqual(paths);
    expect(mostActive).toBe(5);
    expect(startedDuringFirst).toBe(5);
  });
});

describe("download --to", () => {
  test("writes every file, reports the one that failed, and exits 1", async () => {
    const dir = join(home, "new", "dir");
    expect(await run("download", "/a.md", "/gone.md", "b.md", "--to", dir)).toEqual({
      stdout: `wrote ${dir}/a.md (6 bytes)\nwrote ${dir}/b.md (16 bytes)\n`,
      stderr: "Error: /gone.md: File not found\n",
      exitCode: 1,
    });
    expect(readFileSync(join(dir, "b.md"), "utf-8")).toBe("beta, no newline");
    expect(readdirSync(dir).sort()).toEqual(["a.md", "b.md"]);
  });

  test("--json is an array, with one download for a path that is given twice", async () => {
    const dir = join(home, "json");
    const { stdout, exitCode } = await run("download", "--to", dir, "/a.md", "/a.md", "/gone.md", "--json");
    const file = { path: "/a.md", output: join(dir, "a.md"), size: 6, contentType: "text/plain", version: 3, contentHash: null };
    expect(JSON.parse(stdout)).toEqual([file, file, { path: "/gone.md", error: "File not found" }]);
    expect(exitCode).toBe(1);
    expect(requests).toEqual(["raw /a.md", "raw /gone.md"]);
  });

  test("writes every file when the reader of the messages is gone", async () => {
    const dir = join(home, "closed");
    const names = ["n1", "n2", "n3", "n4", "n5", "n6", "n7"]; // more than run at a time
    await shell('"$@" | true', ["download", ...names, "--to", dir]);
    expect(readdirSync(dir).sort()).toEqual(names);
  });

  test.each([
    ["two files with one name", ["/a.md", "/docs/a.md", "--to", "DIR"], "/a.md and /docs/a.md would both be written to DIR/a.md"],
    // The server keeps a double slash: these are two files.
    ["two spellings that can be two files", ["/docs/a.md", "/docs//a.md", "--to", "DIR"], "/docs/a.md and /docs//a.md would both be written to DIR/a.md"],
    ["an empty path", ["/a.md", "", "/b.md", "--to", "DIR"], '"" is not a file path'],
    ["a path without a file name", ["/docs/..", "--to", "DIR"], '"/docs/.." is not a file path'],
    ["an empty directory name", ["/a.md", "--to", ""], "--to needs a local directory"],
    ["--to and -o", ["/a.md", "--to", "DIR", "-o", "DIR/x"], "Give the local path once: with --to or with -o, not both"],
    ["--to and an empty -o", ["/a.md", "--to", "DIR", "-o", ""], "Give the local path once: with --to or with -o, not both"],
    ["three paths without --to", ["/a.md", "/b.md", "DIR"], "To download several files, name a local directory: agent-fs download --to <dir> <path...>"],
  ])("refuses %s before any request", async (_name, args, message) => {
    const dir = join(home, "refused");
    const result = await run("download", ...args.map((arg) => arg.replace("DIR", dir)));
    expect(result).toEqual({ stdout: "", stderr: `Error: ${message.replace("DIR", dir)}\n`, exitCode: 1 });
    expect(requests).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  test("without --to, two arguments stay remote then local", async () => {
    const local = join(home, "local.md");
    writeFileSync(local, "old");
    expect(await run("download", "/a.md", local)).toEqual({ stdout: `wrote ${local} (6 bytes)\n`, stderr: "", exitCode: 0 });
    expect(readFileSync(local, "utf-8")).toBe("alpha\n");
    const { stdout } = await run("download", "/a.md", local, "--json");
    expect(JSON.parse(stdout)).toEqual({ path: "/a.md", output: local, size: 6, contentType: "text/plain", version: 3, contentHash: null });
  });

  test("one path without a target goes to stdout byte for byte", async () => {
    expect(await run("download", "/b.md")).toEqual({ stdout: "beta, no newline", stderr: "", exitCode: 0 });
  });
});
