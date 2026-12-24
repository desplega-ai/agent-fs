import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The helper talks HTTP when it finds AGENT_FS_API_URL and AGENT_FS_API_KEY in its environment, whatever --socket says.
const CLI = resolve(import.meta.dir, "../index.ts");
let home: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "afs-mount-"));
  mkdirSync(join(home, "mnt"));
  writeFileSync(join(home, "agent-fs.sock"), "");
  writeFileSync(join(home, "helper"), '#!/bin/sh\necho "url=$AGENT_FS_API_URL key=$AGENT_FS_API_KEY args=$*"\n', { mode: 0o755 });
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function helperSees(...flags: string[]) {
  const child = Bun.spawn(["bun", "run", CLI, "mount", join(home, "mnt"), "--foreground", ...flags], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      AGENT_FS_HOME: home,
      AGENT_FS_FUSE_BIN: join(home, "helper"),
      AGENT_FS_API_URL: "http://other.example",
      AGENT_FS_API_KEY: "k",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err };
}

test.skipIf(process.platform !== "linux")("a local mount keeps the API variables from the helper, and says so", async () => {
  const { out, err } = await helperSees();
  expect(out).toContain("url= key= args=");
  expect(out).toContain("--socket");
  expect(err).toContain("For http://other.example, pass --remote.");
});

test.skipIf(process.platform !== "linux")("a remote mount gives the helper the key, and no socket", async () => {
  const { out } = await helperSees("--remote");
  expect(out).toContain("key=k args=");
  expect(out).toContain("--api-url http://other.example");
  expect(out).not.toContain("--socket");
});
