import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acceptInviteAsInvitee, createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";
import type { DB } from "@/core";

// A file link ends with the file it was made for: once that file is deleted or
// moved away, a different file stored at the same path needs a link of its own.

// Many public requests from one "IP".
const savedShareLimit = process.env.AGENT_FS_SHARE_RATE_LIMIT;
process.env.AGENT_FS_SHARE_RATE_LIMIT = "0";
afterAll(() => {
  if (savedShareLimit === undefined) delete process.env.AGENT_FS_SHARE_RATE_LIMIT;
  else process.env.AGENT_FS_SHARE_RATE_LIMIT = savedShareLimit;
});

let db: DB;
let app: ReturnType<typeof createApp>;
let orgId: string;
let driveId: string;
/** Wrote and shared the first file. */
let sharer: string;
/** Another member of the drive, who later writes at the same path. */
let author: string;

function keyReq(key: string, path: string, opts?: RequestInit) {
  const headers = new Headers(opts?.headers);
  headers.set("Authorization", `Bearer ${key}`);
  if (opts?.body) headers.set("Content-Type", "application/json");
  return app.request(path, { ...opts, headers });
}

async function register(email: string): Promise<string> {
  const res = await app.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(res.status).toBe(200);
  return (await res.json()).apiKey;
}

async function op(key: string, body: Record<string, unknown>) {
  const res = await keyReq(key, `/orgs/${orgId}/ops`, { method: "POST", body: JSON.stringify({ ...body, driveId }) });
  const json = await res.json();
  expect(res.status, JSON.stringify(json)).toBe(200);
  return json;
}

const write = (key: string, path: string, content: string) => op(key, { op: "write", path, content });

/** A link with no time limit. Returns "/share/<token>". */
async function shareForever(key: string, path: string): Promise<{ id: string; url: string }> {
  const body = await op(key, { op: "share-create", path, expiresIn: null });
  return { id: body.id, url: body.sharePath };
}

/** What a person with only the link gets: no credentials on either request. */
async function open(url: string) {
  const page = await app.request(url);
  const download = await app.request(`${url}/download`);
  return {
    page: { status: page.status, body: await page.text() },
    download: { status: download.status, body: await download.text() },
  };
}

beforeAll(async () => {
  db = createTestDb();
  app = createApp(db, new MockS3Client({ capabilities: { presignedUrls: false } }) as any);
  sharer = await register("sharer@example.com");
  author = await register("author@example.com");
  const org = await keyReq(sharer, "/orgs", { method: "POST", body: JSON.stringify({ name: "team" }) });
  expect(org.status).toBe(201);
  orgId = (await org.json()).id;
  driveId = (await (await keyReq(sharer, `/orgs/${orgId}/drives`)).json()).drives[0].id;
  const invited = await keyReq(sharer, `/orgs/${orgId}/members/invite`, {
    method: "POST",
    body: JSON.stringify({ email: "author@example.com", role: "editor" }),
  });
  expect(invited.status).toBe(200);
  const invite = await invited.json();
  if (invite.status === "pending") acceptInviteAsInvitee(db, invite.token);
});

describe("a file link and the life of its file", () => {
  test("a link shows its live file, ends on delete, move and revoke, and a new link opens a new file", async () => {
    // Live file, and an edit in place: the link shows the current content.
    await write(sharer, "/ctl/a.txt", "CTL-FIRST");
    const a = await shareForever(sharer, "/ctl/a.txt");
    const live = await open(a.url);
    expect(live.page.status).toBe(200);
    expect(live.page.body).toContain("CTL-FIRST");
    expect(live.download).toEqual({ status: 200, body: "CTL-FIRST" });
    await write(author, "/ctl/a.txt", "CTL-EDITED");
    expect((await open(a.url)).download).toEqual({ status: 200, body: "CTL-EDITED" });

    // Deleted: unavailable while nothing is at the path.
    await op(sharer, { op: "rm", path: "/ctl/a.txt" });
    const deleted = await open(a.url);
    expect([404, 410]).toContain(deleted.page.status);
    expect([404, 410]).toContain(deleted.download.status);

    // Moved: the link does not follow the file.
    await write(sharer, "/ctl/b.txt", "CTL-MOVED");
    const b = await shareForever(sharer, "/ctl/b.txt");
    await op(sharer, { op: "mv", from: "/ctl/b.txt", to: "/ctl/b2.txt" });
    const moved = await open(b.url);
    expect([404, 410]).toContain(moved.page.status);
    expect(moved.download.body).not.toContain("CTL-MOVED");

    // Revoked before the delete: a later file at the path has no link.
    await write(sharer, "/ctl/c.txt", "CTL-SHARED");
    const c = await shareForever(sharer, "/ctl/c.txt");
    await op(sharer, { op: "share-revoke", id: c.id });
    await op(sharer, { op: "rm", path: "/ctl/c.txt" });
    await write(author, "/ctl/c.txt", "CTL-LATER");
    const revoked = await open(c.url);
    expect(revoked.page.status).toBe(410);
    expect(revoked.download.status).toBe(410);
    expect(revoked.page.body + revoked.download.body).not.toContain("CTL-LATER");

    // Sharing the later file on purpose works.
    const again = await shareForever(author, "/ctl/c.txt");
    expect((await open(again.url)).download).toEqual({ status: 200, body: "CTL-LATER" });
  });

  test("a new file at the path of a deleted or moved file is not opened by the earlier link", async () => {
    const observed: Record<string, { page: boolean; download: boolean }> = {};

    for (const removal of ["rm", "mv"] as const) {
      const path = `/plans/${removal}.txt`;
      await write(sharer, path, `${removal}-SHARED`);
      const link = await shareForever(sharer, path);
      expect((await open(link.url)).download).toEqual({ status: 200, body: `${removal}-SHARED` });

      if (removal === "rm") await op(sharer, { op: "rm", path });
      else await op(sharer, { op: "mv", from: path, to: "/archive/mv.txt" });
      expect([404, 410]).toContain((await open(link.url)).page.status);

      // Another member writes a different file there and does not share it.
      const later = `${removal}-LATER`;
      await write(author, path, later);
      const after = await open(link.url);
      observed[removal] = {
        page: after.page.status === 200 && after.page.body.includes(later),
        download: after.download.status === 200 && after.download.body === later,
      };
    }

    expect(observed).toEqual({
      rm: { page: false, download: false },
      mv: { page: false, download: false },
    });
  });
});
