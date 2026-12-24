import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { schema } from "../../db/index.js";
import { createDrive, setDriveMember, updateDriveMemberRole } from "../../identity/drives.js";
import { acceptInvite } from "../../identity/invites.js";
import { inviteToOrg } from "../../identity/orgs.js";
import { getUserDriveRole } from "../../identity/rbac.js";
import { createUser } from "../../identity/users.js";
import { ValidationError } from "../../errors.js";
import { createTestContext } from "../../test-utils.js";
import { MAX_SUBSCRIPTIONS_PER_ORG } from "../../webhooks/events.js";
import { claimDueDeliveries } from "../../webhooks/worker.js";
import { dispatchOp } from "../index.js";
import { indexTextForSearch } from "../search-index.js";

// Every database call is async, so other requests run between any two of them.
// Each of these reads, decides, then writes: without its transaction they break.

const outcomes = async (runs: Promise<unknown>[]) => {
  const results = await Promise.allSettled(runs);
  return { ok: results.filter((r) => r.status === "fulfilled").length, errors: results.flatMap((r) => (r.status === "rejected" ? [r.reason] : [])) };
};

describe("races between requests", () => {
  test("two admins who demote each other leave one admin", async () => {
    const { db, orgId, userId } = await createTestContext();
    const { user: peer } = await createUser(db, { email: "peer@example.com" });
    for (let round = 0; round < 5; round++) {
      const { id: driveId } = await createDrive(db, { orgId, name: `work-${round}`, creatorUserId: userId });
      await setDriveMember(db, { driveId, userId: peer.id, role: "admin" });
      const { ok, errors } = await outcomes(
        [userId, peer.id].map((id) => updateDriveMemberRole(db, { driveId, userId: id, role: "viewer" }))
      );
      expect([ok, errors.length]).toEqual([1, 1]);
      expect(errors[0]).toBeInstanceOf(ValidationError);
      const roles = [await getUserDriveRole(db, userId, driveId), await getUserDriveRole(db, peer.id, driveId)];
      expect(roles.sort()).toEqual(["admin", "viewer"]);
    }
  });

  test("an invite token works once", async () => {
    const { db, orgId, userId } = await createTestContext();
    const invite = await inviteToOrg(db, { orgId, email: "new@example.com", role: "editor", invitedBy: userId });
    const { user } = await createUser(db, { email: "new@example.com" });
    if (!("token" in invite)) throw new Error("expected a pending invite");
    const { ok } = await outcomes(Array.from({ length: 6 }, () => acceptInvite(db, { token: invite.token as string, userId: user.id })));
    expect(ok).toBe(1);
  });

  test("parallel creates stop at the webhook limit", async () => {
    const saved = { ...process.env };
    process.env.AGENT_FS_SECRETS_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.AGENT_FS_WEBHOOK_ALLOWED_HOSTS = "hooks.test";
    try {
      const { ctx, db } = await createTestContext();
      const create = () => dispatchOp(ctx, "webhook-create", { url: "https://hooks.test/a", eventTypes: ["file.changed"] });
      const { ok, errors } = await outcomes(Array.from({ length: MAX_SUBSCRIPTIONS_PER_ORG + 3 }, create));
      expect(errors.map((error) => error.message)).toEqual(Array(3).fill(expect.stringContaining("the limit is 25")));
      expect(ok).toBe(MAX_SUBSCRIPTIONS_PER_ORG);
      expect(await db.select().from(schema.webhookSubscriptions).all()).toHaveLength(MAX_SUBSCRIPTIONS_PER_ORG);
    } finally {
      for (const key of ["AGENT_FS_SECRETS_KEY", "AGENT_FS_WEBHOOK_ALLOWED_HOSTS"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  }, 20_000);

  test("two workers never claim the same delivery", async () => {
    const { db, orgId, userId } = await createTestContext();
    const now = Date.now();
    const at = new Date(now - 1_000);
    await db.insert(schema.webhookSubscriptions)
      .values({ id: "hook", orgId, url: "https://hooks.example.com", eventTypes: "[]", secretCiphertext: "x", createdBy: userId, createdAt: at, updatedAt: at }).run();
    await db.insert(schema.webhookDeliveries).values(
      Array.from({ length: 60 }, (_, i) => ({
        id: `d${i}`, subscriptionId: "hook", eventId: `e${i}`, eventType: "file.changed", payload: "{}", nextAttemptAt: at, createdAt: at,
      }))
    ).run();
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimDueDeliveries(db, { now, batch: 10 })));
    const ids = claims.flat().map((claim) => claim.id);
    expect(ids.length).toBeGreaterThanOrEqual(10);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // With image vectors the job writes no status of its own, so nothing else would clash with the delete.
  test.each(["text", "image"])("a file deleted while its %s is being indexed stays out of the index", async (kind) => {
    const { ctx, db } = await createTestContext();
    if (kind === "image") {
      const vector = () => new Array(768).fill(1);
      ctx.embeddingProvider = {
        name: "test", dimensions: 768, supportsMime: () => true,
        embedQuery: async () => vector(), embedDocuments: async (texts) => texts.map(vector),
      };
    }
    await dispatchOp(ctx, "write", { path: "/a.md", content: "first" });
    await db.search.deleteDocument({ path: "/a.md", driveId: ctx.driveId });
    const put = db.search.putDocument.bind(db.search);
    let paused!: () => void;
    let resume!: () => void;
    const pausing = new Promise<void>((resolve) => (paused = resolve));
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    db.search.putDocument = async (doc) => {
      paused();
      await resumed;
      return put(doc);
    };
    const indexing = indexTextForSearch(ctx, "/a.md", "stale");
    await pausing;
    const removing = dispatchOp(ctx, "rm", { path: "/a.md" });
    // Postgres finishes the delete here. SQLite makes it wait for the job.
    await Promise.race([removing, Bun.sleep(300)]);
    resume();
    await Promise.all([indexing, removing]);
    expect(await db.search.documentContent({ path: "/a.md", driveId: ctx.driveId })).toBeNull();
  });

  test("writes, reads and searches at the same time keep files, versions and the index in step", async () => {
    const { ctx, db, driveId } = await createTestContext();
    const work = Array.from({ length: 48 }, async (_, i) => {
      const path = `/f${i % 12}.md`;
      await dispatchOp(ctx, "write", { path, content: `word${i} shared` });
      if (i % 3 === 0) await dispatchOp(ctx, "fts", { pattern: "shared" });
      if (i % 3 === 1) await dispatchOp(ctx, "ls", { path: "/" });
      // A transaction that rolls back must take nothing of the others with it.
      if (i % 3 === 2) {
        await db.transaction(async (tx) => {
          await tx.delete(schema.files).run();
          throw new Error("undo");
        }).catch(() => {});
      }
    });
    await Promise.all(work);
    const files = await db.select().from(schema.files).where(eq(schema.files.driveId, driveId)).all();
    expect(files).toHaveLength(12);
    for (const { path } of files) {
      const versions = await db.select({ version: schema.fileVersions.version }).from(schema.fileVersions)
        .where(and(eq(schema.fileVersions.driveId, driveId), eq(schema.fileVersions.path, path))).orderBy(schema.fileVersions.version).all();
      expect(versions.map((v) => v.version)).toEqual([1, 2, 3, 4]);
    }
    const { matches } = (await dispatchOp(ctx, "fts", { pattern: "shared" })) as { matches: unknown[] };
    expect(matches).toHaveLength(12);
  }, 20_000);
});
