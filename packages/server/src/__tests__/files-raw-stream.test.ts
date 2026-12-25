import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentS3Client, createUser, getS3Key, listDrives, listUserOrgs, LocalStorageAdapter } from "@/core";
import type { StorageAdapter } from "@/core";
import { createTestDb } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";

const FILE = Buffer.alloc(48 * 1024 * 1024, "0123456789abcdef");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The app over `s3`, on a real socket: a client that disconnects is part of what is tested. */
async function serve(s3: StorageAdapter) {
  const db = createTestDb();
  const { user, apiKey } = await createUser(db, { email: "stream@example.com" });
  const orgId = (await listUserOrgs(db, user.id))[0].id;
  const driveId = (await listDrives(db, orgId))[0].id;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp(db, s3).fetch });
  const request = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, { ...init, headers: { Authorization: `Bearer ${apiKey}`, ...(init.headers as Record<string, string>) } });
  return {
    server,
    request,
    raw: (path: string, init?: RequestInit) => request(`/orgs/${orgId}/drives/${driveId}/files${path}/raw`, init),
    op: async (body: object) => (await request(`/orgs/${orgId}/ops`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json(),
    key: (path: string) => getS3Key(orgId, driveId, path),
  };
}

async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20);
  expect(done()).toBe(true);
}

describe("GET /raw of a large file on S3", () => {
  let storage: http.Server;
  let app: Awaited<ReturnType<typeof serve>>;
  let sent = 0;
  let open = 0;
  let stallAt = Number.POSITIVE_INFINITY;

  beforeAll(async () => {
    storage = http.createServer((req, res) => {
      if (req.url!.includes("missing")) return void res.writeHead(404).end();
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      const body = range ? FILE.subarray(Number(range[1]), Number(range[2]) + 1) : FILE;
      res.writeHead(range ? 206 : 200, {
        "content-length": body.length,
        "content-type": "video/mp4",
        ...(range && { "content-range": `bytes ${range[1]}-${range[2]}/${FILE.length}` }),
      });
      if (req.method === "HEAD") return void res.end();
      open++;
      res.on("close", () => { open--; });
      Readable.from((async function* () {
        for (let i = 0; i < body.length; i += 1024 * 1024) {
          if (i >= stallAt) await new Promise(() => {});
          const chunk = body.subarray(i, i + 1024 * 1024);
          sent += chunk.length;
          yield chunk;
        }
      })()).pipe(res);
    });
    await new Promise<void>((resolve) => storage.listen(0, "127.0.0.1", resolve));
    const s3 = new AgentS3Client({
      provider: "minio",
      bucket: "b",
      region: "us-east-1",
      endpoint: `http://127.0.0.1:${(storage.address() as AddressInfo).port}`,
      accessKeyId: "k",
      secretAccessKey: "s",
    });
    (s3 as unknown as { chunkWaitMs: number }).chunkWaitMs = 300;
    app = await serve(s3);
  });
  afterAll(() => {
    app.server.stop(true);
    storage.closeAllConnections();
    storage.close();
  });
  beforeEach(() => {
    sent = 0;
    stallAt = Number.POSITIVE_INFINITY;
  });

  test("the server reads storage no faster than the client reads, and a disconnect ends that read", async () => {
    const client = new AbortController();
    const res = await app.raw("/v.mp4", { signal: client.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();
    await Bun.sleep(300);
    expect(sent).toBeLessThan(FILE.length);
    expect(open).toBe(1);

    client.abort();
    reader.releaseLock(); // Used here, so garbage collection cannot end the download earlier.
    await until(() => open === 0);
    expect(sent).toBeLessThan(FILE.length);
  });

  test("a full and a range read hold every byte", async () => {
    const whole = await app.raw("/v.mp4");
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(sha256(await whole.bytes())).toBe(sha256(FILE));

    const part = await app.raw("/v.mp4", { headers: { Range: "bytes=5-" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 5-${FILE.length - 1}/${FILE.length}`);
    expect(sha256(await part.bytes())).toBe(sha256(FILE.subarray(5)));
  });

  test("HEAD names the size and leaves no storage read open", async () => {
    const res = await app.raw("/v.mp4", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(FILE.length));
    await until(() => open === 0);
    expect(sent).toBeLessThan(FILE.length);
  });

  test("a body that stalls in storage breaks the download, and the server lives on", async () => {
    stallAt = 4 * 1024 * 1024;
    await expect(app.raw("/v.mp4").then((res) => res.bytes())).rejects.toThrow();
    await until(() => open === 0);
    expect((await app.request("/health")).status).toBe(200);
  });

  test("a missing file is still the structured 404", async () => {
    const res = await app.raw("/missing.mp4");
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("NOT_FOUND");
  });
});

describe("a large file on the local backend", () => {
  let root: string;
  let app: Awaited<ReturnType<typeof serve>>;
  let share: { sharePath: string; id: string };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "afs-raw-stream-"));
    const s3 = new LocalStorageAdapter({ root });
    // A share of a large file must never go through the read that holds it whole.
    const getObject = s3.getObject.bind(s3);
    s3.getObject = async (...args) => {
      const got = await getObject(...args);
      expect(got.body.length).toBeLessThanOrEqual(1024 * 1024);
      return got;
    };
    app = await serve(s3);
    await app.op({ op: "write", path: "/v.mp4", content: "x" });
    await s3.putObject(app.key("/v.mp4"), FILE, undefined, "video/mp4");
    share = await app.op({ op: "share-create", path: "/v.mp4" }) as typeof share;
  });
  afterAll(async () => {
    app.server.stop(true);
    await rm(root, { recursive: true, force: true });
  });

  test("GET /raw, full and by range", async () => {
    expect(sha256(await (await app.raw("/v.mp4")).bytes())).toBe(sha256(FILE));
    const part = await app.raw("/v.mp4", { headers: { Range: "bytes=-2097152" } });
    expect(part.status).toBe(206);
    expect(sha256(await part.bytes())).toBe(sha256(FILE.subarray(-2097152)));
  });

  test("share /download and /raw, until the link is revoked", async () => {
    for (const route of ["download", "raw"]) {
      const res = await app.request(`${share.sharePath}/${route}`);
      expect(res.status, route).toBe(200);
      expect(sha256(await res.bytes()), route).toBe(sha256(FILE));
    }
    await app.op({ op: "share-revoke", id: share.id });
    expect((await app.request(`${share.sharePath}/download`)).status).toBe(410);
  });
});
