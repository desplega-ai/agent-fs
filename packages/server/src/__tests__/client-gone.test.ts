import { afterAll, beforeEach, expect, test } from "bun:test";
import { AgentS3Client } from "../../../core/src/s3/client.js";
import { createTestContext } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";

// Storage that lists without end: each answer names one key and points to a next page.
let lists = 0;
let onList = () => {};
let onPut = async () => {};
const storage = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method === "PUT") {
      await onPut();
      return new Response(null, { headers: { etag: '"e"', "x-amz-version-id": "v1" } });
    }
    const prefix = new URL(req.url).searchParams.get("prefix");
    if (prefix === null) return new Response(null, { status: 404 });
    lists++;
    onList();
    return new Response(
      `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t${lists}</NextContinuationToken>` +
        `<Contents><Key>${prefix}f${lists}.md</Key><Size>1</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>`,
      { headers: { "content-type": "application/xml" } },
    );
  },
});
const { db, apiKey, orgId, driveId } = createTestContext();
const s3 = new AgentS3Client({
  provider: "s3", bucket: "b", region: "us-east-1", versioningEnabled: true,
  endpoint: `http://127.0.0.1:${storage.port}`, accessKeyId: "k", secretAccessKey: "s",
});
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createApp(db, s3).fetch });
afterAll(() => {
  server.stop(true);
  storage.stop(true);
});
beforeEach(() => { lists = 0; });

const call = (body: object, signal?: AbortSignal) =>
  fetch(`http://127.0.0.1:${server.port}/orgs/${orgId}/ops`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ driveId, ...body }),
    signal,
  });

test.each([
  { op: "tree" },
  { op: "tree", depth: 1 },
  { op: "glob", pattern: "**" },
  { op: "ls", path: "/" },
])("the listing of a dropped %j stops", async (body) => {
  const controller = new AbortController();
  onList = () => { if (lists === 3) controller.abort(); };
  await expect(call(body, controller.signal)).rejects.toMatchObject({ name: "AbortError" });

  // The page on its way may still arrive. Then storage gets no more requests.
  const settled = async () => { const before = lists; await Bun.sleep(150); return lists === before; };
  const until = Date.now() + 2_000;
  let stopped = false;
  while (!(stopped = await settled()) && Date.now() < until);
  expect(stopped).toBe(true);
});

test("a write whose client left still finishes", async () => {
  const controller = new AbortController();
  onPut = async () => { controller.abort(); await Bun.sleep(100); };
  await expect(call({ op: "write", path: "/kept.md", content: "kept" }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });

  const row = () => db.$client.query("SELECT size, is_deleted FROM files WHERE path = '/kept.md'").get();
  const until = Date.now() + 2_000;
  while (!row() && Date.now() < until) await Bun.sleep(20);
  expect(row()).toMatchObject({ size: 4, is_deleted: 0 });
});
