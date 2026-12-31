import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStorageAdapter } from "@/core";
import type { StorageAdapter } from "@/core";
import { createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";

const savedLimit = process.env.AGENT_FS_SHARE_RATE_LIMIT;
process.env.AGENT_FS_SHARE_RATE_LIMIT = "0";
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "afs-share-bytes-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  if (savedLimit === undefined) delete process.env.AGENT_FS_SHARE_RATE_LIMIT;
  else process.env.AGENT_FS_SHARE_RATE_LIMIT = savedLimit;
});

const BYTES = "0123456789";

async function setup(s3: StorageAdapter) {
  const app = createApp(await createTestDb(), s3);
  const reg = await app.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "bytes@example.com" }),
  });
  const { apiKey, orgId } = await reg.json();
  const op = async (body: Record<string, unknown>) => {
    const res = await app.request(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return res.json();
  };
  await op({ op: "write", path: "/clip.mp4", content: BYTES });
  const share: { id: string; sharePath: string } = await op({ op: "share-create", path: "/clip.mp4" });
  return { app, op, share };
}

const backends: Array<[string, () => StorageAdapter]> = [
  ["S3", () => new MockS3Client({ capabilities: { presignedUrls: true } })],
  ["local", () => new LocalStorageAdapter({ root })],
];

describe.each(backends)("share bytes on the %s backend", (_, storage) => {
  describe.each(["raw", "download"])("/%s", (route) => {
    test("come from this server, never from a storage URL, and stop at the revoke", async () => {
      const { app, op, share } = await setup(storage());
      const url = `${share.sharePath}/${route}`;
      const live = await app.request(url);
      expect(live.headers.get("location")).toBeNull();
      expect(live.status).toBe(200);
      expect(live.headers.get("accept-ranges")).toBe("bytes");
      expect(await live.text()).toBe(BYTES);

      await op({ op: "share-revoke", id: share.id });
      for (const range of [undefined, "bytes=2-4", "bytes=99-"]) {
        const after = await app.request(url, range ? { headers: { Range: range } } : {});
        expect(after.status).toBe(410);
        expect(await after.text()).toBe("This link has expired");
      }
    });

    test("answer a Range, so players can seek", async () => {
      const { app, share } = await setup(storage());
      const read = (headers: Record<string, string>) => app.request(`${share.sharePath}/${route}`, { headers });

      const part = await read({ Range: "bytes=2-4" });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
      expect(part.headers.get("content-length")).toBe("3");
      expect(part.headers.get("content-type")).toBe("video/mp4");
      expect(part.headers.get("cache-control")).toBe("no-store");
      expect(await part.text()).toBe("234");

      const past = await read({ Range: "bytes=99-" });
      expect(past.status).toBe(416);
      expect(past.headers.get("content-range")).toBe("bytes */10");

      const conditional = await read({ Range: "bytes=2-4", "If-Range": '"1"' });
      expect(conditional.status).toBe(200);
      expect(await conditional.text()).toBe(BYTES);
    });

    test.each([
      ["/pic.png", "cross-origin"],
      ["/song.mp3", "cross-origin"],
      ["/clip.mp4", "cross-origin"],
      ["/doc.pdf", "same-origin"],
      ["/page.html", "same-origin"],
      // /raw does not serve these two.
      ...(route === "download" ? [["/logo.svg", "same-origin"], ["/notes.md", "same-origin"]] : []),
    ])("%s is %s, whole and in part", async (path, policy) => {
      const { app, op } = await setup(storage());
      await op({ op: "write", path, content: BYTES });
      const { sharePath } = await op({ op: "share-create", path });
      const whole = await app.request(`${sharePath}/${route}`);
      expect(whole.status).toBe(200);
      expect(whole.headers.get("cross-origin-resource-policy")).toBe(policy);
      const part = await app.request(`${sharePath}/${route}`, { headers: { Range: "bytes=2-4" } });
      // HTML on /raw is always whole.
      expect(part.status).toBe(route === "raw" && path === "/page.html" ? 200 : 206);
      expect(part.headers.get("cross-origin-resource-policy")).toBe(policy);
    });

    test("a password-protected image stays same-origin", async () => {
      const { app, op } = await setup(storage());
      await op({ op: "write", path: "/pic.png", content: BYTES });
      const { sharePath, password } = await op({ op: "share-create", path: "/pic.png", generatePassword: true });
      const unlocked = await app.request(`${sharePath}/unlock`, { method: "POST", body: new URLSearchParams({ password }) });
      const Cookie = unlocked.headers.get("set-cookie")!.split(";")[0];
      for (const range of [undefined, "bytes=2-4"]) {
        const res = await app.request(`${sharePath}/${route}`, { headers: { Cookie, ...(range && { Range: range }) } });
        expect(res.status).toBe(range ? 206 : 200);
        expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      }
    });

    test.each(["bytes=2-4", "bytes=99-"])("a revoke during the storage read of %s releases nothing", async (range) => {
      const s3 = storage();
      const { app, op, share } = await setup(s3);
      // The last storage call of a range that selects bytes, and the only one of a range that does not.
      const method = range === "bytes=99-" ? "headObject" : "getObjectStream";
      const original = (s3[method] as (...args: unknown[]) => Promise<unknown>).bind(s3);
      Object.assign(s3, {
        [method]: async (...args: unknown[]) => {
          const result = await original(...args);
          await op({ op: "share-revoke", id: share.id });
          return result;
        },
      });
      const res = await app.request(`${share.sharePath}/${route}`, { headers: { Range: range } });
      expect(res.status).toBe(410);
      expect(res.headers.get("content-range")).toBeNull();
      expect(await res.text()).toBe("This link has expired");
    });
  });
});
