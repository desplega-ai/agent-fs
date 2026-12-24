import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import type { ApiClient } from "../api-client.js";
import { registerOpCommands } from "../commands/ops.js";

async function run(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "agent-fs-registration-"));
  try {
    const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../index.ts"), ...args], {
      env: { ...process.env, AGENT_FS_HOME: home, AGENT_FS_API_URL: "http://127.0.0.1:9", AGENT_FS_API_KEY: "unused" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { output: stdout + stderr, exitCode: await proc.exited };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// index.ts builds only the command argv names. Whatever argv looks like, the
// result must read as if every command were there.
test.each([
  [["--help"], 0, /\n {2}docs [^]*\n {2}ls\|list [^]*\n {2}mount [^]*\n {2}server /],
  [["--org", "ls", "--drive=cat", "--json", "sql", "--help"], 0, /^Usage: agent-fs sql /],
  [["help", "comment"], 0, /^Usage: agent-fs comment /],
  [["unmount", "--help"], 0, /^Usage: agent-fs umount\|unmount /],
  [["read", "--help"], 0, /^Usage: agent-fs cat\|read /],
  [["--org", "cat", "list", "--help"], 0, /^Usage: agent-fs ls\|list /],
  [["help", "read"], 0, /^Usage: agent-fs cat\|read /],
  [["drive", "list", "--help"], 0, /^Usage: agent-fs drive list /],
  [["lss"], 1, /unknown command 'lss'\n\(Did you mean .*ls/],
  // --org must not cause a lookup: the answer comes without a server.
  [["--org", "acme", "upload", "a", "b"], 1, /^Error: there is no upload or put command[^]*\n {2}agent-fs write <path> --file <local-file>\n$/],
  [["put", "--help"], 1, /^Error: there is no upload or put command/],
])("%p", async (args, exitCode, expected) => {
  const result = await run(args);
  expect(result.output).toMatch(expected);
  expect(result.exitCode).toBe(exitCode);
});

test("read and list build one command, as cat and ls do", () => {
  for (const [alias, name] of [["read", "cat"], ["list", "ls"]]) {
    const program = new Command();
    registerOpCommands(program, {} as ApiClient, () => "org", undefined, alias);
    expect(program.commands.map((command) => command.name())).toEqual([name]);
  }
});

// Agents read --help into their context. The full text is in `<command> --help`.
test("--help gives each command one line", async () => {
  const { output } = await run(["--help"]);
  const commands = output.slice(output.indexOf("Common commands:"), output.indexOf("Options and details:"));
  // An indented line is the rest of a description that did not fit: add a short one to lib/short-help.ts.
  expect(commands.split("\n").filter((line) => /^ {3}/.test(line) || line.length > 80)).toEqual([]);
  expect(commands).not.toMatch(/upload|\bput\b/);
  expect(output.length).toBeLessThan(5_000);
});
