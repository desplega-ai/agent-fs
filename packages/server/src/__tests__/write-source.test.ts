import { beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { schema } from "../../../core/src/db/index.js";
import { createApp } from "../app.js";

// X-Agent-FS-Source names what made a change. It reaches the file.changed webhook, and a bad
// value never fails the write.

let app: ReturnType<typeof createApp>;
let db: ReturnType<typeof createTestDb>;
let auth: { Authorization: string };
let orgId: string;
let driveId: string;

beforeAll(async () => {
  db = createTestDb();
  app = createApp(db, new MockS3Client() as any);
  const registered = await app.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "source@example.com" }),
  });
  const { apiKey, ...body } = await registered.json();
  auth = { Authorization: `Bearer ${apiKey}` };
  orgId = body.orgId;
  const me = await (await app.request("/auth/me", { headers: auth })).json();
  driveId = me.defaultDriveId;
  const now = new Date();
  db.insert(schema.webhookSubscriptions)
    .values({
      id: "hook",
      orgId,
      driveId,
      url: "https://hooks.example.com/af",
      eventTypes: JSON.stringify(["file.changed"]),
      secretCiphertext: "dummy-ciphertext",
      enabled: true,
      createdBy: db.select().from(schema.users).all()[0]!.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();
});

const lastData = () =>
  JSON.parse(
    (db as unknown as { $client: Database }).$client
      .query<{ payload: string }, []>("SELECT payload FROM webhook_deliveries ORDER BY rowid DESC LIMIT 1")
      .get()!.payload,
  ).data as { path: string; source?: string };

async function write(path: string, source?: string) {
  const response = await app.request(`/orgs/${orgId}/ops`, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      ...(source === undefined ? {} : { "X-Agent-FS-Source": source }),
    },
    body: JSON.stringify({ op: "write", path, content: path }),
  });
  expect(response.status).toBe(200);
  const data = lastData();
  expect(data.path).toBe(path);
  return data;
}

describe("X-Agent-FS-Source", () => {
  test("an op and a raw upload pass it to the webhook", async () => {
    expect((await write("/op.md", "task:1")).source).toBe("task:1");
    const raw = await app.request(`/orgs/${orgId}/drives/${driveId}/files/raw.bin/raw`, {
      method: "PUT",
      headers: { ...auth, "X-Agent-FS-Source": "task:2" },
      body: "bytes",
    });
    expect(raw.status).toBe(200);
    expect(lastData()).toMatchObject({ path: "/raw.bin", source: "task:2" });
  });

  test("no value, a long one or one that is not printable ASCII gives no source", async () => {
    expect("source" in (await write("/none.md"))).toBe(false);
    expect("source" in (await write("/empty.md", " "))).toBe(false);
    expect("source" in (await write("/latin.md", "caf\u00e9"))).toBe(false);
    expect("source" in (await write("/long.md", "x".repeat(201)))).toBe(false);
    expect((await write("/longest.md", "x".repeat(200))).source).toBe("x".repeat(200));
  });
});
