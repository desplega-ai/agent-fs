import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// index.ts builds only the command argv names. Whatever argv looks like, the
// result must read as if every command were there.
test.each([
  [["--help"], 0, /\n {2}docs [^]*\n {2}ls [^]*\n {2}mount [^]*\n {2}server /],
  [["--org", "ls", "--drive=cat", "--json", "sql", "--help"], 0, /^Usage: agent-fs sql /],
  [["help", "comment"], 0, /^Usage: agent-fs comment /],
  [["unmount", "--help"], 0, /^Usage: agent-fs umount\|unmount /],
  [["lss"], 1, /unknown command 'lss'\n\(Did you mean .*ls/],
])("%p", async (args, exitCode, expected) => {
  const home = mkdtempSync(join(tmpdir(), "agent-fs-registration-"));
  try {
    const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../index.ts"), ...args], {
      env: { ...process.env, AGENT_FS_HOME: home, AGENT_FS_API_URL: "http://127.0.0.1:9", AGENT_FS_API_KEY: "unused" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(stdout + stderr).toMatch(expected);
    expect(await proc.exited).toBe(exitCode);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
