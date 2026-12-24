import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each request is a full round trip that the user waits for.
const ORG = "11111111-1111-4111-8111-111111111111";
const DRIVE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const home = mkdtempSync(join(tmpdir(), "agent-fs-requests-"));
let calls: string[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const { pathname } = new URL(req.url);
    calls.push(pathname);
    if (pathname === "/auth/me") return Response.json({ userId: "u", defaultOrgId: ORG, defaultDriveId: DRIVE });
    if (pathname.endsWith("/drives")) return Response.json({ drives: [{ id: DRIVE, name: "notes", isDefault: true }] });
    return Response.json({ comments: [] });
  },
});
afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

test.each([
  ["API key only", {}, ["/auth/me", `/orgs/${ORG}/ops`]],
  ["org from the config", { defaultOrg: ORG }, [`/orgs/${ORG}/drives`, `/orgs/${ORG}/ops`]],
])("comment list, %s: no lookup is repeated or wasted", async (_name, config, expected) => {
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  calls = [];
  // Only this test's settings: a developer's own AGENT_FS_* would answer the lookups.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_FS_"))),
    AGENT_FS_HOME: home,
    AGENT_FS_API_URL: server.url.origin,
    AGENT_FS_API_KEY: "k",
  };
  const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../index.ts"), "comment", "list"], { env, stdout: "ignore", stderr: "pipe" });
  expect(await new Response(proc.stderr).text()).toBe("");
  expect(await proc.exited).toBe(0);
  expect(calls).toEqual(expected);
});
