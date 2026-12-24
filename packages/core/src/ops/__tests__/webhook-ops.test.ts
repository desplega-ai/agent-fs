import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type { Server } from "bun";
import type { SQLQueryBindings } from "bun:sqlite";
import { and, eq, type SQL } from "drizzle-orm";
import { Webhook } from "standardwebhooks";
import { createTestContext, onPostgres, recordQueries } from "../../test-utils.js";
import { schema } from "../../db/index.js";
import type { DB } from "../../db/index.js";
import { EditConflictError, NotFoundError, PermissionDeniedError, ValidationError } from "../../errors.js";
import { createUser } from "../../identity/users.js";
import { createDrive } from "../../identity/drives.js";
import { grantDriveRole, grantOrgRole } from "../../identity/grants.js";
import { listUserOrgs } from "../../identity/orgs.js";
import { listDrives } from "../../identity/drives.js";
import { dispatchOp } from "../index.js";
import type { OpContext } from "../types.js";
import { __resetEncryptionKeyForTests, getWebhookSecretKey } from "../../webhooks/crypto/key.js";
import { decryptSecret } from "../../webhooks/crypto/secrets-cipher.js";
import {
  COMMENT_WEBHOOK_EVENT_TYPES,
  MAX_SUBSCRIPTIONS_PER_ORG,
  RETRY_SCHEDULE_MS,
  WEBHOOK_EVENT_TYPES,
} from "../../webhooks/events.js";
import {
  DELIVERY_BATCH,
  failBatchEndSql,
  failBatchSql,
  failLeftoversSql,
  type PublicWebhook,
} from "../../webhooks/subscriptions.js";
import type { PublicDelivery } from "../../webhooks/deliveries.js";
import { claimDueDeliveries, runWebhookTickForTests, startWebhookWorker, stopWebhookWorker } from "../../webhooks/worker.js";

// Fixed test key: in-memory DBs must never auto-generate one in a real home.
const TEST_KEY = Buffer.alloc(32, 7).toString("base64");

interface Received {
  headers: Record<string, string>;
  body: string;
}

let server: Server<unknown>;
let receiverUrl: string;
const received: Received[] = [];
let receiverStatus = 200;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "AGENT_FS_SECRETS_KEY",
  "AGENT_FS_SECRETS_KEY_FILE",
  "AGENT_FS_WEBHOOK_ALLOWED_HOSTS",
  "AGENT_FS_WEBHOOK_ALLOW_PRIVATE",
  "AGENT_FS_WEBHOOK_WORKER",
];

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      received.push({ headers: Object.fromEntries(req.headers.entries()), body: await req.text() });
      return new Response("pong", { status: receiverStatus });
    },
  });
  receiverUrl = `http://127.0.0.1:${server.port}/hook`;
  process.env.AGENT_FS_SECRETS_KEY = TEST_KEY;
  delete process.env.AGENT_FS_SECRETS_KEY_FILE;
  delete process.env.AGENT_FS_WEBHOOK_ALLOW_PRIVATE;
  delete process.env.AGENT_FS_WEBHOOK_WORKER;
  // hooks.test is allowlisted so creates never touch real DNS.
  process.env.AGENT_FS_WEBHOOK_ALLOWED_HOSTS = `hooks.test,127.0.0.1:${server.port}`;
  __resetEncryptionKeyForTests();
});

afterAll(() => {
  server.stop(true);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  __resetEncryptionKeyForTests();
});

beforeEach(() => {
  received.length = 0;
  receiverStatus = 200;
});

const URL_A = "https://hooks.test/a";

/**
 * Owner (org admin, drive admin), plus members of the org's default drive:
 * viewer, editor, drive admin (org editor) and org admin (drive viewer).
 */
async function fixture() {
  const base = await createTestContext();
  const { db, ctx } = base;
  const member = async (email: string, orgRole: "viewer" | "editor" | "admin", driveRole: "viewer" | "editor" | "admin") => {
    const { user } = await createUser(db, { email });
    await grantOrgRole(db, { orgId: ctx.orgId, userId: user.id, role: orgRole });
    await grantDriveRole(db, { driveId: ctx.driveId, userId: user.id, role: driveRole });
    return user.id;
  };
  const viewer = await member("viewer@example.com", "viewer", "viewer");
  const editor = await member("editor@example.com", "editor", "editor");
  const driveAdmin = await member("driveadmin@example.com", "editor", "admin");
  const orgAdmin = await member("orgadmin@example.com", "admin", "viewer");
  const as = (userId: string, driveId = ctx.driveId): OpContext => ({ ...ctx, userId, driveId });
  return { ...base, viewer, editor, driveAdmin, orgAdmin, as };
}

type Created = PublicWebhook & { secret: string };

function op<T = any>(ctx: OpContext, name: string, params: unknown): Promise<NoInfer<T>> {
  return dispatchOp(ctx, name, params) as Promise<NoInfer<T>>;
}

function storedRow(db: DB, id: string) {
  return db.select().from(schema.webhookSubscriptions).where(eq(schema.webhookSubscriptions.id, id)).get();
}

async function addPendingDelivery(db: DB, subscriptionId: string): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date();
  await db.insert(schema.webhookDeliveries)
    .values({
      id,
      subscriptionId,
      eventId: crypto.randomUUID(),
      eventType: "comment.created",
      payload: "{}",
      nextAttemptAt: now,
      leaseUntil: now,
      createdAt: now,
    })
    .run();
  return id;
}

function deliveryRows(db: DB, subscriptionId?: string) {
  return db
    .select()
    .from(schema.webhookDeliveries)
    .where(subscriptionId ? eq(schema.webhookDeliveries.subscriptionId, subscriptionId) : undefined)
    .all();
}

describe("webhook ops", () => {
  test("webhook-list keeps creation order when hooks share a createdAt millisecond", async () => {
    const { ctx } = await fixture();
    // Freeze the clock so every hook gets the same createdAt; ids are random UUIDs.
    setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) {
        ids.push((await op<Created>(ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] })).id);
      }
      const { webhooks } = await op<{ webhooks: PublicWebhook[] }>(ctx, "webhook-list", {});
      expect(webhooks.map((w) => w.id)).toEqual(ids);
    } finally {
      setSystemTime();
    }
  });

  test("create, list, update, test and delete round-trip", async () => {
    const { ctx, db, driveId } = await fixture();

    const created = await op<Created>(ctx, "webhook-create", {
      url: receiverUrl,
      eventTypes: ["comment.mentioned", "comment.created", "comment.mentioned"],
      description: "  agents  ",
    });
    expect(created).toMatchObject({
      scope: "drive",
      driveId,
      url: receiverUrl,
      description: "agents",
      eventTypes: ["comment.mentioned", "comment.created"],
      enabled: true,
      disabledReason: null,
      disabledAt: null,
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      createdBy: ctx.userId,
      workerEnabled: false,
    });
    expect(created.secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(typeof created.createdAt).toBe("string");

    const listed = await op<{ webhooks: PublicWebhook[] }>(ctx, "webhook-list", {});
    expect(listed.webhooks.map((w) => w.id)).toEqual([created.id]);
    expect(listed.webhooks[0]).not.toHaveProperty("secret");
    expect(JSON.stringify(listed)).not.toContain(created.secret);

    const updated = await op<PublicWebhook>(ctx, "webhook-update", {
      id: created.id,
      eventTypes: ["comment.resolved"],
      description: "",
    });
    expect(updated).toMatchObject({ eventTypes: ["comment.resolved"], description: null });
    expect(updated).not.toHaveProperty("secret");

    const result = await op(ctx, "webhook-test", { id: created.id });
    expect(result).toMatchObject({ ok: true, statusCode: 200 });
    expect(result.webhookId).toMatch(/^ping_[0-9a-f-]{36}$/);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(received).toHaveLength(1);
    const ping = new Webhook(created.secret).verify(received[0].body, received[0].headers) as any;
    expect(ping.type).toBe("ping");
    expect(ping.data).toEqual({ subscriptionId: created.id, orgId: ctx.orgId, driveId });
    expect(new Date(ping.timestamp).toISOString()).toBe(ping.timestamp);
    expect(received[0].headers["webhook-id"]).toBe(result.webhookId);
    // A test ping writes no delivery row and touches no counter.
    expect(await deliveryRows(db)).toHaveLength(0);
    expect(await storedRow(db, created.id)).toMatchObject({ consecutiveFailures: 0, lastSuccessAt: null, lastFailureAt: null });

    await addPendingDelivery(db, created.id);
    expect(await op(ctx, "webhook-delete", { id: created.id })).toEqual({ deleted: true });
    expect(await storedRow(db, created.id)).toBeUndefined();
    expect(await deliveryRows(db)).toHaveLength(0);
    expect((await op<{ webhooks: PublicWebhook[] }>(ctx, "webhook-list", {})).webhooks).toEqual([]);
    await expect(op(ctx, "webhook-test", { id: created.id })).rejects.toBeInstanceOf(NotFoundError);
  });

  test("the secret is returned only on create and rotate, and stored encrypted", async () => {
    const { ctx, db } = await fixture();
    const created = await op<Created>(ctx, "webhook-create", { url: receiverUrl, eventTypes: ["comment.created"] });
    const row = (await storedRow(db, created.id))!;
    expect(row.secretCiphertext).not.toBe(created.secret);
    expect(row.secretCiphertext).not.toContain(created.secret.slice(6));
    expect(decryptSecret(row.secretCiphertext, await getWebhookSecretKey(db))).toBe(created.secret);

    const rotated = await op<Created>(ctx, "webhook-update", { id: created.id, rotateSecret: true });
    expect(rotated.secret).toMatch(/^whsec_/);
    expect(rotated.secret).not.toBe(created.secret);
    expect(decryptSecret((await storedRow(db, created.id))!.secretCiphertext, await getWebhookSecretKey(db))).toBe(rotated.secret);

    // The ping is signed with the new secret only.
    expect((await op(ctx, "webhook-test", { id: created.id })).ok).toBe(true);
    const [req] = received;
    expect(() => new Webhook(rotated.secret).verify(req.body, req.headers)).not.toThrow();
    expect(() => new Webhook(created.secret).verify(req.body, req.headers)).toThrow();

    const list = await op<{ webhooks: PublicWebhook[] }>(ctx, "webhook-list", { scope: "drive" });
    expect(JSON.stringify(list)).not.toContain(rotated.secret);
  });

  test("disable fails pending deliveries; enable clears the disabled state", async () => {
    const { ctx, db } = await fixture();
    const created = await op<Created>(ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const pending = await addPendingDelivery(db, created.id);
    await db.update(schema.webhookSubscriptions)
      .set({ consecutiveFailures: 3, failingSince: new Date() })
      .where(eq(schema.webhookSubscriptions.id, created.id))
      .run();

    const disabled = await op<PublicWebhook>(ctx, "webhook-update", { id: created.id, enabled: false });
    expect(disabled).toMatchObject({ enabled: false, disabledReason: "manual" });
    expect(disabled.disabledAt).not.toBeNull();
    const failed = (await deliveryRows(db, created.id)).find((d) => d.id === pending)!;
    expect(failed).toMatchObject({ status: "failed", lastError: "subscription disabled", leaseUntil: null });

    // Disabling again keeps the original reason.
    await db.update(schema.webhookSubscriptions)
      .set({ disabledReason: "gone" })
      .where(eq(schema.webhookSubscriptions.id, created.id))
      .run();
    expect((await op<PublicWebhook>(ctx, "webhook-update", { id: created.id, enabled: false })).disabledReason).toBe("gone");

    const enabled = await op<PublicWebhook>(ctx, "webhook-update", { id: created.id, enabled: true });
    expect(enabled).toMatchObject({ enabled: true, disabledReason: null, disabledAt: null, consecutiveFailures: 0 });
    expect((await storedRow(db, created.id))!.failingSince).toBeNull();
  });

  test("webhook-test reports a failing receiver without counting it", async () => {
    const { ctx, db } = await fixture();
    const created = await op<Created>(ctx, "webhook-create", { url: receiverUrl, eventTypes: ["comment.created"] });
    receiverStatus = 500;
    const result = await op(ctx, "webhook-test", { id: created.id });
    expect(result).toMatchObject({ ok: false, statusCode: 500, error: "HTTP 500: pong" });
    expect(await storedRow(db, created.id)).toMatchObject({ consecutiveFailures: 0, lastFailureAt: null, enabled: true });
  });

  test("workerEnabled reflects AGENT_FS_WEBHOOK_WORKER", async () => {
    const { ctx } = await fixture();
    await op(ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    process.env.AGENT_FS_WEBHOOK_WORKER = "true";
    try {
      const { webhooks } = await op<{ webhooks: PublicWebhook[] }>(ctx, "webhook-list", {});
      expect(webhooks[0].workerEnabled).toBe(true);
    } finally {
      delete process.env.AGENT_FS_WEBHOOK_WORKER;
    }
  });

  test("create refuses private targets and invalid input", async () => {
    const { ctx } = await fixture();
    const err = await op(ctx, "webhook-create", {
      url: "http://169.254.169.254/x",
      eventTypes: ["comment.created"],
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.field).toBe("url");

    await expect(
      op(ctx, "webhook-create", { url: "https://10.0.0.5/x", eventTypes: ["comment.created"] })).rejects.toBeInstanceOf(ValidationError);
    await expect(
      op(ctx, "webhook-update", {
        id: (await op<Created>(ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] })).id,
        url: "http://127.0.0.1:1/x",
      })).rejects.toBeInstanceOf(ValidationError);

    for (const eventTypes of [["ping"], ["file.*"], [], ["comment.created", "nope"]]) {
      await expect(op(ctx, "webhook-create", { url: URL_A, eventTypes })).rejects.toBeInstanceOf(ValidationError);
    }
    await expect(op(ctx, "webhook-create", { url: "not a url", eventTypes: ["comment.created"] })).rejects.toBeInstanceOf(ValidationError);
    await expect(op(ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "all" })).rejects.toBeInstanceOf(ValidationError);
  });

  test("eventTypes is required, so no hook gets file.changed unless it lists it", async () => {
    const { ctx } = await fixture();
    await expect(op(ctx, "webhook-create", { url: URL_A })).rejects.toBeInstanceOf(ValidationError);
    const all = await op<Created>(ctx, "webhook-create", { url: URL_A, eventTypes: [...WEBHOOK_EVENT_TYPES] });
    expect(all.eventTypes).toEqual([...WEBHOOK_EVENT_TYPES]);
    expect(all.eventTypes).toContain("file.changed");
    const comments = await op<Created>(ctx, "webhook-create", { url: URL_A, eventTypes: [...COMMENT_WEBHOOK_EVENT_TYPES] });
    expect(comments.eventTypes).not.toContain("file.changed");
    // An update that leaves eventTypes out keeps the stored set.
    const updated = await op<PublicWebhook>(ctx, "webhook-update", { id: comments.id, description: "x" });
    expect(updated.eventTypes).toEqual([...COMMENT_WEBHOOK_EVENT_TYPES]);
  });

  test("pathPrefix is stored as a normalized /dir/, cleared by '' or '/', and refuses dot segments", async () => {
    const { ctx, db } = await fixture();
    const created = await op<Created>(ctx, "webhook-create", {
      url: URL_A,
      eventTypes: ["file.changed"],
      pathPrefix: " docs/specs ",
    });
    expect(created.pathPrefix).toBe("/docs/specs/");
    expect((await storedRow(db, created.id))?.pathPrefix).toBe("/docs/specs/");
    expect((await op<{ webhooks: PublicWebhook[] }>(ctx, "webhook-list", {})).webhooks[0].pathPrefix).toBe("/docs/specs/");

    expect((await op<PublicWebhook>(ctx, "webhook-update", { id: created.id, pathPrefix: "/a/" })).pathPrefix).toBe("/a/");
    expect((await op<PublicWebhook>(ctx, "webhook-update", { id: created.id, description: "x" })).pathPrefix).toBe("/a/");
    expect((await op<PublicWebhook>(ctx, "webhook-update", { id: created.id, pathPrefix: "/" })).pathPrefix).toBeNull();
    await op(ctx, "webhook-update", { id: created.id, pathPrefix: "/a" });
    expect((await op<PublicWebhook>(ctx, "webhook-update", { id: created.id, pathPrefix: "" })).pathPrefix).toBeNull();

    const root = await op<Created>(ctx, "webhook-create", { url: URL_A, eventTypes: ["file.changed"], pathPrefix: "/" });
    expect(root.pathPrefix).toBeNull();
    const plain = await op<Created>(ctx, "webhook-create", { url: URL_A, eventTypes: ["file.changed"] });
    expect(plain.pathPrefix).toBeNull();

    for (const pathPrefix of ["/a/../b", "..", "/a/./", "a\\..\\b", "/a\u0000"]) {
      const err = await op(ctx, "webhook-create", { url: URL_A, eventTypes: ["file.changed"], pathPrefix }).catch((e) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.field).toBe("pathPrefix");
    }
    const err = await op(ctx, "webhook-update", { id: created.id, pathPrefix: "/x/../y" }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
  });

  test(`caps webhooks at ${MAX_SUBSCRIPTIONS_PER_ORG} per org, drive and org scope combined`, async () => {
    const { ctx, as, driveAdmin } = await fixture();
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_ORG; i++) {
      await op(i % 2 ? ctx : as(driveAdmin), "webhook-create", {
        url: `${URL_A}/${i}`,
        eventTypes: ["comment.created"],
        ...(i % 2 ? { scope: "org" } : {}),
      });
    }
    const err = await op(ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain(`limit is ${MAX_SUBSCRIPTIONS_PER_ORG}`);
  });
});

describe("webhook ops RBAC", () => {
  test.each(["viewer", "editor"] as const)("a drive %s is refused every op on both scopes", async (who) => {
    const f = await fixture();
    const caller = f.as(f[who]);
    const driveHook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const orgHook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "org" });

    const calls: Array<[string, unknown]> = [
      ["webhook-create", { url: URL_A, eventTypes: ["comment.created"] }],
      ["webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "org" }],
      ["webhook-list", {}],
      ["webhook-list", { scope: "drive" }],
      ["webhook-list", { scope: "org" }],
    ];
    for (const id of [driveHook.id, orgHook.id]) {
      calls.push(
        ["webhook-update", { id, description: "x" }],
        ["webhook-update", { id, rotateSecret: true }],
        ["webhook-delete", { id }],
        ["webhook-test", { id }]
      );
    }
    for (const [name, params] of calls) {
      const err = await op(caller, name, params).catch((e) => e);
      expect(err, `${who} ${name} ${JSON.stringify(params)}`).toBeInstanceOf(PermissionDeniedError);
    }
    // Nothing changed and nothing was sent.
    expect((await storedRow(f.db, driveHook.id))!.description).toBeNull();
    expect(await storedRow(f.db, orgHook.id)).toBeDefined();
    expect(received).toHaveLength(0);
  });

  test("a drive admin who is not an org admin manages drive hooks only", async () => {
    const f = await fixture();
    const caller = f.as(f.driveAdmin);
    const orgHook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "org" });

    const mine = await op<Created>(caller, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    expect(mine.scope).toBe("drive");
    await expect(
      op(caller, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "org" })).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(op(caller, "webhook-list", { scope: "org" })).rejects.toBeInstanceOf(PermissionDeniedError);
    for (const [name, params] of [
      ["webhook-update", { id: orgHook.id, enabled: false }],
      ["webhook-delete", { id: orgHook.id }],
      ["webhook-test", { id: orgHook.id }],
    ] as const) {
      await expect(op(caller, name, params)).rejects.toBeInstanceOf(PermissionDeniedError);
    }

    // "all" shows this drive's hooks only.
    const { webhooks } = await op<{ webhooks: PublicWebhook[] }>(caller, "webhook-list", {});
    expect(webhooks.map((w) => w.id)).toEqual([mine.id]);
    expect((await op<PublicWebhook>(caller, "webhook-update", { id: mine.id, description: "ok" })).description).toBe("ok");
    expect(await op(caller, "webhook-delete", { id: mine.id })).toEqual({ deleted: true });
  });

  test("an org admin (drive viewer) manages drive and org hooks", async () => {
    const f = await fixture();
    const caller = f.as(f.orgAdmin);
    const ownersDriveHook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const orgHook = await op<Created>(caller, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "org" });
    expect(orgHook).toMatchObject({ scope: "org", driveId: null });
    const driveHook = await op<Created>(caller, "webhook-create", { url: receiverUrl, eventTypes: ["comment.created"] });

    const { webhooks } = await op<{ webhooks: PublicWebhook[] }>(caller, "webhook-list", {});
    expect(webhooks.map((w) => w.id)).toEqual([orgHook.id, ownersDriveHook.id, driveHook.id]);
    expect((await op<{ webhooks: PublicWebhook[] }>(caller, "webhook-list", { scope: "org" })).webhooks.map((w) => w.id)).toEqual([orgHook.id]);
    expect((await op<{ webhooks: PublicWebhook[] }>(caller, "webhook-list", { scope: "drive" })).webhooks.map((w) => w.id)).toEqual([ownersDriveHook.id, driveHook.id]);

    expect((await op<PublicWebhook>(caller, "webhook-update", { id: ownersDriveHook.id, enabled: false })).enabled).toBe(false);
    expect((await op(caller, "webhook-test", { id: driveHook.id })).ok).toBe(true);
    expect(await op(caller, "webhook-delete", { id: orgHook.id })).toEqual({ deleted: true });
  });

  test("a hook id from another drive or another org is NotFound", async () => {
    const f = await fixture();
    const driveB = await createDrive(f.db, { orgId: f.ctx.orgId, name: "second", creatorUserId: f.ctx.userId });
    const inB = await op<Created>(f.as(f.ctx.userId, driveB.id), "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });

    const other = (await createUser(f.db, { email: "other@example.com" })).user;
    const otherOrg = (await listUserOrgs(f.db, other.id))[0];
    const otherCtx: OpContext = { ...f.ctx, userId: other.id, orgId: otherOrg.id, driveId: (await listDrives(f.db, otherOrg.id))[0].id };
    const foreignDrive = await op<Created>(otherCtx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const foreignOrg = await op<Created>(otherCtx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "org" });

    for (const id of [inB.id, foreignDrive.id, foreignOrg.id, "no-such-id"]) {
      for (const [name, params] of [
        ["webhook-update", { id, enabled: false }],
        ["webhook-delete", { id }],
        ["webhook-test", { id }],
      ] as const) {
        await expect(op(f.ctx, name, params)).rejects.toBeInstanceOf(NotFoundError);
      }
    }
    // The drive-B hook is still reachable from drive B, and nothing was touched.
    expect((await op<{ webhooks: PublicWebhook[] }>(f.as(f.ctx.userId, driveB.id), "webhook-list", { scope: "drive" })).webhooks.map((w) => w.id)).toEqual([inB.id]);
    expect((await op<{ webhooks: PublicWebhook[] }>(f.ctx, "webhook-list", {})).webhooks).toEqual([]);
    for (const id of [inB.id, foreignDrive.id, foreignOrg.id]) expect((await storedRow(f.db, id))!.enabled).toBe(true);
  });
});

type DeliveryPage = { deliveries: PublicDelivery[]; nextCursor: string | null };

/** A delivery row in a given state, created `ageMs` ago. */
async function addDelivery(
  db: DB,
  subscriptionId: string,
  p: {
    status?: "pending" | "delivered" | "failed";
    attempts?: number;
    ageMs?: number;
    leaseUntil?: Date | null;
    payload?: string;
  } = {}
) {
  const id = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const at = new Date(Date.now() - (p.ageMs ?? 0));
  const payload = p.payload ?? JSON.stringify({ type: "comment.created", timestamp: at.toISOString(), data: { eventId } });
  await db.insert(schema.webhookDeliveries)
    .values({
      id,
      subscriptionId,
      eventId,
      eventType: "comment.created",
      payload,
      status: p.status ?? "pending",
      attempts: p.attempts ?? 0,
      nextAttemptAt: at,
      leaseUntil: p.leaseUntil ?? null,
      lastAttemptAt: p.attempts ? at : null,
      lastStatusCode: p.status === "failed" ? 500 : null,
      lastError: p.status === "failed" ? "HTTP 500" : null,
      createdAt: at,
    })
    .run();
  return { id, eventId, payload };
}

function deliveryRow(db: DB, id: string) {
  return db.select().from(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.id, id)).get()!;
}

describe("webhook-deliveries", () => {
  test("omits the payload by default and includes it with includePayload, newest first", async () => {
    const f = await fixture();
    const hook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const older = await addDelivery(f.db, hook.id, { status: "delivered", attempts: 1, ageMs: 2_000 });
    const newer = await addDelivery(f.db, hook.id, { status: "failed", attempts: 8, ageMs: 1_000 });

    const plain = await op<DeliveryPage>(f.ctx, "webhook-deliveries", { id: hook.id });
    expect(plain.deliveries.map((d) => d.id)).toEqual([newer.id, older.id]);
    expect(plain.nextCursor).toBeNull();
    for (const d of plain.deliveries) expect("payload" in d).toBe(false);
    expect(plain.deliveries[0]).toMatchObject({
      subscriptionId: hook.id,
      eventId: newer.eventId,
      eventType: "comment.created",
      status: "failed",
      attempts: 8,
      nextAttemptAt: null,
      lastStatusCode: 500,
      lastError: "HTTP 500",
    });

    const full = await op<DeliveryPage>(f.ctx, "webhook-deliveries", { id: hook.id, includePayload: true });
    expect(full.deliveries.map((d) => d.payload)).toEqual([newer.payload, older.payload]);
  });

  test("pages with nextCursor and filters by status", async () => {
    const f = await fixture();
    const hook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const ids: string[] = [];
    for (const age of [5, 4, 3, 2, 1]) {
      ids.push((await addDelivery(f.db, hook.id, { status: age % 2 ? "failed" : "delivered", ageMs: age * 1_000 })).id);
    }
    const newestFirst = [...ids].reverse();

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const res: DeliveryPage = await op<DeliveryPage>(f.ctx, "webhook-deliveries", { id: hook.id, limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...res.deliveries.map((d) => d.id));
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    expect(seen).toEqual(newestFirst);

    const failed = await op<DeliveryPage>(f.ctx, "webhook-deliveries", { id: hook.id, status: "failed" });
    expect(failed.deliveries.map((d) => d.status)).toEqual(["failed", "failed", "failed"]);

    await expect(op(f.ctx, "webhook-deliveries", { id: hook.id, cursor: "garbage" })).rejects.toBeInstanceOf(ValidationError);
    await expect(op(f.ctx, "webhook-deliveries", { id: hook.id, limit: 201 })).rejects.toBeInstanceOf(ValidationError);
  });

  test("a deleted hook's deliveries are gone; another hook's are not listed", async () => {
    const f = await fixture();
    const a = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const b = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const inA = await addDelivery(f.db, a.id);
    await addDelivery(f.db, b.id);
    expect((await op<DeliveryPage>(f.ctx, "webhook-deliveries", { id: a.id })).deliveries.map((d) => d.id)).toEqual([inA.id]);
    await op(f.ctx, "webhook-delete", { id: a.id });
    await expect(op(f.ctx, "webhook-deliveries", { id: a.id })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("webhook-redeliver", () => {
  test("resets status, next_attempt_at and lease_until, keeps attempts, and the worker resends it", async () => {
    const f = await fixture();
    const hook = await op<Created>(f.ctx, "webhook-create", { url: receiverUrl, eventTypes: ["comment.created"] });
    const failed = await addDelivery(f.db, hook.id, { status: "failed", attempts: 8, ageMs: 3_600_000, leaseUntil: new Date(Date.now() - 3_000_000) });
    const delivered = await addDelivery(f.db, hook.id, { status: "delivered", attempts: 1, ageMs: 60_000 });

    const before = Date.now();
    const out = await op<PublicDelivery>(f.ctx, "webhook-redeliver", { deliveryId: failed.id });
    expect(out).toMatchObject({ id: failed.id, status: "pending", attempts: 8 });
    const row = await deliveryRow(f.db, failed.id);
    expect(row!.status).toBe("pending");
    expect(row!.attempts).toBe(8);
    expect(row!.leaseUntil).toBeNull();
    expect(row!.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(row!.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    // History is kept until the next attempt overwrites it.
    expect(row!.lastError).toBe("HTTP 500");

    expect((await op<PublicDelivery>(f.ctx, "webhook-redeliver", { deliveryId: delivered.id })).status).toBe("pending");

    const summary = await runWebhookTickForTests(f.db);
    expect(summary).toMatchObject({ claimed: 2, delivered: 2 });
    expect(received.map((r) => r.headers["webhook-id"]).sort()).toEqual([failed.eventId, delivered.eventId].sort());
    const resent = received.find((r) => r.headers["webhook-id"] === failed.eventId)!;
    expect(resent.body).toBe(failed.payload);
    expect(new Webhook(hook.secret).verify(resent.body, resent.headers)).toBeTruthy();
    expect(await deliveryRow(f.db, failed.id)).toMatchObject({ status: "delivered", attempts: 9 });
  });

  test("is refused while the hook is disabled, and works once it is re-enabled", async () => {
    const f = await fixture();
    const hook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const row = await addDelivery(f.db, hook.id, { status: "failed", attempts: 3 });
    await op(f.ctx, "webhook-update", { id: hook.id, enabled: false });

    const err = await op(f.ctx, "webhook-redeliver", { deliveryId: row.id }).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("disabled");
    expect(await deliveryRow(f.db, row.id)).toMatchObject({ status: "failed", attempts: 3 });

    await op(f.ctx, "webhook-update", { id: hook.id, enabled: true });
    expect((await op<PublicDelivery>(f.ctx, "webhook-redeliver", { deliveryId: row.id })).status).toBe("pending");
  });

  test("is refused while the delivery is being sent", async () => {
    const f = await fixture();
    const hook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const leaseUntil = new Date(Date.now() + 60_000);
    const inFlight = await addDelivery(f.db, hook.id, { status: "pending", attempts: 1, leaseUntil });
    await expect(op(f.ctx, "webhook-redeliver", { deliveryId: inFlight.id })).rejects.toBeInstanceOf(EditConflictError);
    expect((await deliveryRow(f.db, inFlight.id))!.leaseUntil?.getTime()).toBe(leaseUntil.getTime());
  });
});

describe("webhook delivery ops RBAC", () => {
  test.each(["viewer", "editor"] as const)("a drive %s gets the same denial as on the hook itself", async (who) => {
    const f = await fixture();
    const caller = f.as(f[who]);
    for (const scope of ["drive", "org"] as const) {
      const hook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope });
      const row = await addDelivery(f.db, hook.id, { status: "failed", attempts: 2 });
      const onHook = await op(caller, "webhook-update", { id: hook.id, description: "x" }).catch((e) => e);
      expect(onHook).toBeInstanceOf(PermissionDeniedError);
      for (const [name, params] of [
        ["webhook-deliveries", { id: hook.id }],
        ["webhook-deliveries", { id: hook.id, includePayload: true }],
        ["webhook-redeliver", { deliveryId: row.id }],
      ] as const) {
        const err = await op(caller, name, params).catch((e) => e);
        expect(err, `${who} ${name} on a ${scope} hook`).toBeInstanceOf(PermissionDeniedError);
        expect(err.toJSON()).toEqual(onHook.toJSON());
      }
      expect(await deliveryRow(f.db, row.id)).toMatchObject({ status: "failed", attempts: 2 });
    }
  });

  test("a drive admin reads drive-hook deliveries but not org-hook ones; an org admin reads both", async () => {
    const f = await fixture();
    const driveHook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const orgHook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "org" });
    const inDrive = await addDelivery(f.db, driveHook.id, { status: "failed" });
    const inOrg = await addDelivery(f.db, orgHook.id, { status: "failed" });

    const driveAdmin = f.as(f.driveAdmin);
    expect((await op<DeliveryPage>(driveAdmin, "webhook-deliveries", { id: driveHook.id })).deliveries).toHaveLength(1);
    await expect(op(driveAdmin, "webhook-deliveries", { id: orgHook.id })).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(op(driveAdmin, "webhook-redeliver", { deliveryId: inOrg.id })).rejects.toBeInstanceOf(PermissionDeniedError);
    expect((await op<PublicDelivery>(driveAdmin, "webhook-redeliver", { deliveryId: inDrive.id })).status).toBe("pending");

    const orgAdmin = f.as(f.orgAdmin);
    expect((await op<DeliveryPage>(orgAdmin, "webhook-deliveries", { id: orgHook.id })).deliveries).toHaveLength(1);
    expect((await op<PublicDelivery>(orgAdmin, "webhook-redeliver", { deliveryId: inOrg.id })).status).toBe("pending");
  });

  test("a delivery of a hook in another drive or org is NotFound", async () => {
    const f = await fixture();
    const driveB = await createDrive(f.db, { orgId: f.ctx.orgId, name: "second", creatorUserId: f.ctx.userId });
    const inB = await op<Created>(f.as(f.ctx.userId, driveB.id), "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const other = (await createUser(f.db, { email: "other@example.com" })).user;
    const otherOrg = (await listUserOrgs(f.db, other.id))[0];
    const otherCtx: OpContext = { ...f.ctx, userId: other.id, orgId: otherOrg.id, driveId: (await listDrives(f.db, otherOrg.id))[0].id };
    const foreign = await op<Created>(otherCtx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"], scope: "org" });

    for (const hook of [inB, foreign]) {
      const row = await addDelivery(f.db, hook.id, { status: "failed" });
      await expect(op(f.ctx, "webhook-deliveries", { id: hook.id })).rejects.toBeInstanceOf(NotFoundError);
      await expect(op(f.ctx, "webhook-redeliver", { deliveryId: row.id })).rejects.toBeInstanceOf(NotFoundError);
      expect((await deliveryRow(f.db, row.id))!.status).toBe("failed");
    }
    await expect(op(f.ctx, "webhook-redeliver", { deliveryId: "no-such-id" })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("disabling or deleting a hook with a large backlog", () => {
  const BACKLOG = 4 * DELIVERY_BATCH;
  const DISABLED = { status: "failed", lastError: "subscription disabled", leaseUntil: null };
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const pendingOf = async (db: DB, id: string) => (await deliveryRows(db, id)).filter((d) => d.status === "pending");

  /** Two hooks; the first has `BACKLOG` pending deliveries, three created per millisecond, and one delivered row. */
  async function backlog() {
    const f = await fixture();
    const hook = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const other = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    const start = Date.now() - 60_000;
    const row = (subscriptionId: string, i: number, status: "pending" | "delivered" = "pending") => {
      const at = new Date(start + Math.floor(i / 3));
      return { id: crypto.randomUUID(), subscriptionId, eventId: crypto.randomUUID(), eventType: "comment.created", payload: "{}", status, nextAttemptAt: at, createdAt: at };
    };
    const rows = Array.from({ length: BACKLOG }, (_, i) => row(hook.id, i));
    await f.db.insert(schema.webhookDeliveries).values([...rows, row(hook.id, 700, "delivered"), row(other.id, 700)]).run();
    const pending = () => {
      const d = schema.webhookDeliveries;
      return f.db.$count(d, and(eq(d.subscriptionId, hook.id), eq(d.status, "pending")));
    };
    const claimable = async () =>
      (await claimDueDeliveries(f.db, { now: Date.now(), batch: 100 })).filter((c) => c.subscriptionId === hook.id).length;
    /** Starts a disable and returns once it has committed, with the backlog still in progress. */
    const startDisable = async () => {
      const run = op(f.ctx, "webhook-update", { id: hook.id, enabled: false });
      while ((await storedRow(f.db, hook.id))!.enabled) await turn();
      return { run };
    };
    return { ...f, hook, other, pending, claimable, startDisable };
  }

  /** Calls `before` ahead of every statement that matches. */
  function intercept(db: DB, match: RegExp, before: () => void | Promise<void>): () => void {
    const { client } = db;
    const execute = client.execute;
    client.execute = async (sql, params, mode) => {
      if (match.test(sql)) await before();
      return execute.call(client, sql, params, mode);
    };
    return () => {
      client.execute = execute;
    };
  }

  /** Make the database fail at the second statement that matches, as a crash there would leave it. */
  function failAtSecond(db: DB, match: RegExp): () => void {
    let seen = 0;
    return intercept(db, match, () => {
      if (++seen === 2) throw new Error("crash");
    });
  }

  /** Event-loop turns that other work gets while `run` is in progress. */
  async function turnsDuring(run: Promise<unknown>): Promise<number> {
    let done = false;
    let turns = 0;
    const settled = run.finally(() => (done = true));
    while (!done) {
      await turn();
      turns++;
    }
    await settled;
    return turns;
  }

  test("a disable fails every pending delivery and lets other work run in between", async () => {
    const f = await backlog();
    expect(await turnsDuring(op(f.ctx, "webhook-update", { id: f.hook.id, enabled: false }))).toBeGreaterThanOrEqual(3);

    const rows = await deliveryRows(f.db, f.hook.id);
    expect(rows.filter((d) => d.status === "delivered").length).toBe(1);
    const failed = rows.filter((d) => d.status !== "delivered");
    expect(failed.length).toBe(BACKLOG);
    for (const d of failed) expect(d).toMatchObject(DISABLED);
    expect((await deliveryRows(f.db, f.other.id))[0].status).toBe("pending");
  });

  test("a delete removes the hook and its deliveries and lets other work run in between", async () => {
    const f = await backlog();
    expect(await turnsDuring(op(f.ctx, "webhook-delete", { id: f.hook.id }))).toBeGreaterThanOrEqual(3);
    expect(await storedRow(f.db, f.hook.id)).toBeUndefined();
    expect((await deliveryRows(f.db)).map((d) => d.subscriptionId)).toEqual([f.other.id]);
  });

  test("nothing is sent once a disable has started", async () => {
    const f = await backlog();
    const { run } = await f.startDisable();
    expect(await f.pending()).toBeGreaterThan(0);
    expect(await f.claimable()).toBe(0);
    await run;
    expect(await f.pending()).toBe(0);
  });

  test("a 410 answer fails the whole backlog", async () => {
    const f = await backlog();
    await f.db.delete(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.subscriptionId, f.other.id)).run();
    const gone = (async () => new Response(null, { status: 410 })) as unknown as typeof fetch;
    await runWebhookTickForTests(f.db, { fetchImpl: gone, batch: 1 });
    expect(await storedRow(f.db, f.hook.id)).toMatchObject({ enabled: false, disabledReason: "gone" });
    expect(await f.pending()).toBe(0);
  });

  describe("after a crash in the middle of a disable", () => {
    async function crashed() {
      const f = await backlog();
      const restore = failAtSecond(f.db, /^UPDATE webhook_deliveries/);
      const answer = await op<Created>(f.ctx, "webhook-update", { id: f.hook.id, enabled: false, rotateSecret: true });
      restore();
      // The new secret is saved, so the caller must get it.
      expect(answer.enabled).toBe(false);
      const row = (await storedRow(f.db, f.hook.id))!;
      expect(answer.secret).toBe(decryptSecret(row.secretCiphertext, await getWebhookSecretKey(f.db)));
      expect(row).toMatchObject({ enabled: false, disabledReason: "manual" });
      expect(await f.pending()).toBeGreaterThan(0);
      expect(await f.claimable()).toBe(0);
      return f;
    }

    test("a second disable finishes it", async () => {
      const f = await crashed();
      await op(f.ctx, "webhook-update", { id: f.hook.id, enabled: false });
      expect(await f.pending()).toBe(0);
    });

    test("an enable fails the old deliveries instead of sending them", async () => {
      const f = await crashed();
      await op(f.ctx, "webhook-update", { id: f.hook.id, enabled: true });
      expect((await storedRow(f.db, f.hook.id))?.enabled).toBe(true);
      expect(await f.pending()).toBe(0);
    });

    test("the next start of the delivery worker finishes it", async () => {
      const f = await crashed();
      const ok = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
      startWebhookWorker(f.db, { fetchImpl: ok, pollMs: 60_000 });
      try {
        const deadline = Date.now() + 5_000;
        while (await f.pending() > 0 && Date.now() < deadline) await Bun.sleep(5);
        expect(await f.pending()).toBe(0);
        expect((await deliveryRows(f.db, f.hook.id)).filter((d) => d.status === "delivered").length).toBe(1);
      } finally {
        await stopWebhookWorker();
      }
    });
  });

  test("a delete that crashed leaves a disabled hook, and the next delete finishes", async () => {
    const f = await backlog();
    const restore = failAtSecond(f.db, /^DELETE FROM webhook_deliveries/);
    await expect(op(f.ctx, "webhook-delete", { id: f.hook.id })).rejects.toThrow("crash");
    restore();
    expect((await deliveryRows(f.db, f.hook.id)).length).toBe(BACKLOG + 1 - DELIVERY_BATCH);
    expect((await storedRow(f.db, f.hook.id))?.enabled).toBe(false);
    expect(await f.claimable()).toBe(0);
    await op(f.ctx, "webhook-delete", { id: f.hook.id });
    expect((await deliveryRows(f.db)).map((d) => d.subscriptionId)).toEqual([f.other.id]);
  });

  test("an enable during a disable fails the old deliveries and keeps the new ones", async () => {
    const f = await backlog();
    const { run } = await f.startDisable();
    expect(await f.pending()).toBeGreaterThan(0);
    await op(f.ctx, "webhook-update", { id: f.hook.id, enabled: true });
    expect(await f.pending()).toBe(0);
    const queued = await addPendingDelivery(f.db, f.hook.id);
    await run;
    expect((await pendingOf(f.db, f.hook.id)).map((d) => d.id)).toEqual([queued]);
  });

  test("a delivery that is queued between the statements of a disable's batch is kept", async () => {
    const f = await fixture();
    const { id } = await op<Created>(f.ctx, "webhook-create", { url: URL_A, eventTypes: ["comment.created"] });
    await addPendingDelivery(f.db, id);
    const inBatch = Promise.withResolvers<void>();
    const restore = intercept(f.db, /^SELECT created_at AS at/, () => {
      inBatch.resolve();
      return Bun.sleep(100);
    });
    const disable = op(f.ctx, "webhook-update", { id, enabled: false });
    await inBatch.promise;
    await op(f.ctx, "webhook-update", { id, enabled: true });
    const queued = await addPendingDelivery(f.db, id);
    await disable;
    restore();
    expect((await pendingOf(f.db, id)).map((d) => d.id)).toEqual([queued]);
  });

  // On Postgres the two updates run in parallel, and either may commit last.
  test.skipIf(onPostgres)("a later update wins over an enable that is still running", async () => {
    const f = await backlog();
    await op(f.ctx, "webhook-update", { id: f.hook.id, enabled: false });
    const enable = op(f.ctx, "webhook-update", { id: f.hook.id, enabled: true });
    await turn();
    await op(f.ctx, "webhook-update", { id: f.hook.id, enabled: false });
    await enable;
    expect((await storedRow(f.db, f.hook.id))?.enabled).toBe(false);
  });

  describe("an enabled hook keeps its pending deliveries, and no statement walks them", () => {
    const walks = (db: DB) => {
      const queries = recordQueries(db);
      return () => queries.filter(({ sql }) => /^SELECT created_at AS at|'subscription disabled'/.test(sql)).length;
    };

    test("when a delivery has used up its retries", async () => {
      const f = await backlog();
      await f.db.update(schema.webhookDeliveries).set({ attempts: RETRY_SCHEDULE_MS.length }).run();
      const walked = walks(f.db);
      const down = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
      expect(await runWebhookTickForTests(f.db, { fetchImpl: down, batch: 10 })).toMatchObject({ claimed: 10, failed: 10 });
      expect((await storedRow(f.db, f.hook.id))?.enabled).toBe(true);
      expect(await f.pending()).toBe(BACKLOG - 10);
      expect(walked()).toBe(0);
    });

    test("when it is enabled again", async () => {
      const f = await backlog();
      const walked = walks(f.db);
      await op(f.ctx, "webhook-update", { id: f.hook.id, enabled: true });
      expect(await f.pending()).toBe(BACKLOG);
      expect(walked()).toBe(0);
    });

    // On Postgres a batch can be in progress while the enable commits. It is then rolled back.
    test.skipIf(onPostgres)("when it is enabled during a disable", async () => {
      const f = await backlog();
      const { run } = await f.startDisable();
      await op(f.ctx, "webhook-update", { id: f.hook.id, enabled: true });
      const walked = walks(f.db);
      await run;
      expect(walked()).toBe(0);
    });
  });

  describe("the delivery worker", () => {
    const noFetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;

    test("finishes an interrupted disable every hour", async () => {
      const f = await backlog();
      const timers = spyOn(globalThis, "setInterval");
      startWebhookWorker(f.db, { fetchImpl: noFetch, pollMs: 60_000 });
      const hourly = timers.mock.calls.find(([, ms]) => ms === 60 * 60 * 1000)![0] as () => void;
      timers.mockRestore();
      try {
        await f.db.update(schema.webhookSubscriptions).set({ enabled: false }).where(eq(schema.webhookSubscriptions.id, f.hook.id)).run();
        hourly();
        const deadline = Date.now() + 5_000;
        while (await f.pending() > 0 && Date.now() < deadline) await Bun.sleep(5);
        expect(await f.pending()).toBe(0);
      } finally {
        await stopWebhookWorker();
      }
    });

    test("writes nothing after it stopped", async () => {
      const f = await backlog();
      await f.db.update(schema.webhookSubscriptions).set({ enabled: false }).run();
      startWebhookWorker(f.db, { fetchImpl: noFetch, pollMs: 60_000 });
      while (await f.pending() === BACKLOG) await turn();
      await stopWebhookWorker();
      const left = await f.pending();
      expect(left).toBeGreaterThan(0);
      await Bun.sleep(50);
      expect(await f.pending()).toBe(left);
    });
  });

  test.skipIf(onPostgres)("the statements walk the hook's own rows by creation time", async () => {
    const { db } = await fixture();
    const queries = recordQueries(db);
    const plan = async (statement: SQL) => {
      await db.run(statement);
      const { sql, params } = queries.at(-1)!;
      return (db.$client.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params as SQLQueryBindings[]) as Array<{ detail: string }>).map((r) => r.detail).join("\n");
    };
    const end = await plan(failBatchEndSql(db, "s", 0));
    expect(end).toContain("USING COVERING INDEX idx_webhook_deliveries_sub (subscription_id=? AND created_at>?)");
    expect(end).not.toContain("TEMP B-TREE");
    expect(await plan(failBatchSql(db, "s", 0, 1))).toContain(
      "USING INDEX idx_webhook_deliveries_sub (subscription_id=? AND created_at>? AND created_at<?)"
    );
    expect(await plan(failLeftoversSql(db, "s"))).toContain("USING INDEX idx_webhook_deliveries_due");
  });
});
