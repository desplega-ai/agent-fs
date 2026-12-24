import { afterAll, beforeEach, expect, test } from "bun:test";
import { AgentS3Client } from "../../../core/src/s3/client.js";
import { schema } from "../../../core/src/db/index.js";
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
const { db, apiKey, orgId, driveId } = await createTestContext();
const s3 = new AgentS3Client({
  provider: "s3", bucket: "b", region: "us-east-1", versioningEnabled: true,
  endpoint: `http://127.0.0.1:${storage.port}`, accessKeyId: "k", secretAccessKey: "s",
});
const app = createApp(db, s3);
// What the server did with a request, also when its client no longer listens.
let onRequest = () => {};
let onAnswer = (_status: number) => {};
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req, srv) {
    onRequest();
    const res = await app.fetch(req, srv);
    onAnswer(res.status);
    return res;
  },
});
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

  expect(await listingStops()).toBe(true);
});

/** The page on its way may still arrive. Then storage gets no more requests. */
async function listingStops() {
  const settled = async () => { const before = lists; await Bun.sleep(150); return lists === before; };
  const until = Date.now() + 2_000;
  let stopped = false;
  while (!(stopped = await settled()) && Date.now() < until);
  return stopped;
}

test("a dropped grep stops matching", async () => {
  // Each line backtracks for milliseconds, so matching all of them takes seconds.
  // One longer line would not do: the engine gives up on it after about a second.
  await db.search.putDocument({ path: "/slow.txt", driveId, content: Array(400).fill("a".repeat(22) + "!").join("\n") });
  const controller = new AbortController();
  onRequest = () => { setTimeout(() => controller.abort(), 100); };
  const answered = new Promise<number>((resolve) => { onAnswer = resolve; });
  await expect(call({ op: "grep", pattern: "^(a+)+$", path: "/" }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  onRequest = () => {};

  // Far below the 10 s limit of grep.
  expect(await Promise.race([answered, Bun.sleep(3_000).then(() => "still matching")])).toBe(499);
}, 15_000);

test("the glob listing of an sql query stops at its deadline", async () => {
  process.env.AGENT_FS_SQL_TIMEOUT_MS = "300";
  try {
    const res = await call({ op: "sql", query: "SELECT * FROM t", tables: { t: "/**/*.csv" } });
    expect(((await res.json()) as { message: string }).message).toContain("timed out");
  } finally {
    delete process.env.AGENT_FS_SQL_TIMEOUT_MS;
  }
  expect(lists).toBeGreaterThan(0);
  expect(await listingStops()).toBe(true);
});

test("a write whose client left still finishes", async () => {
  const controller = new AbortController();
  onPut = async () => { controller.abort(); await Bun.sleep(100); };
  await expect(call({ op: "write", path: "/kept.md", content: "kept" }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });

  const row = () => db.select().from(schema.files).get();
  const until = Date.now() + 2_000;
  while (!(await row()) && Date.now() < until) await Bun.sleep(20);
  expect(await row()).toMatchObject({ path: "/kept.md", size: 4, isDeleted: false });
});
