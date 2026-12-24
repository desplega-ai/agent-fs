import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDatabase, schema } from "../../db/index.js";
import { createTestDb, onPostgres } from "../../test-utils.js";
import type { DB } from "../../db/index.js";
import {
  createUser,
  getUserByApiKey,
  getUserByEmail,
  resetApiKey,
  resetApiKeyOrgless,
} from "../users.js";
import { createUserApiKey, resetOrgScopedKey } from "../api-keys.js";
import { createOrg, listUserOrgs, getOrg, inviteToOrg, addDriveMember, removeOrgMember } from "../orgs.js";
import {
  createDrive,
  listDrives,
  listDrivesForUser,
  listManageableDrives,
  getDrive,
  setDriveMember,
  updateDriveMemberRole,
  removeDriveMember,
} from "../drives.js";
import {
  checkPermission,
  getRequiredRole,
  getUserDriveRole,
  getUserOrgRole,
  roleAtLeast,
  requireDriveRole,
  requireOrgRole,
  requireDriveAdmin,
  assertDriveInOrg,
} from "../rbac.js";
import { resolveContext } from "../context.js";
import { NotFoundError, PermissionDeniedError, ValidationError } from "../../errors.js";

const TEST_DB = join(tmpdir(), `agent-fs-identity-test-${Date.now()}.db`);
let db: DB;

beforeAll(() => {
  db = createTestDb(TEST_DB);
}, 30_000);

afterAll(() => {
  try {
    unlinkSync(TEST_DB);
    unlinkSync(TEST_DB + "-wal");
    unlinkSync(TEST_DB + "-shm");
  } catch {}
});

describe("User management", () => {
  let userId: string;
  let apiKey: string;

  test("createUser creates user with API key, personal org, and default drive", async () => {
    const result = await createUser(db, { email: "alice@example.com" });

    expect(result.user.email).toBe("alice@example.com");
    expect(result.apiKey).toMatch(/^af_[0-9a-f]{64}$/);
    userId = result.user.id;
    apiKey = result.apiKey;

    // Should have a personal org
    const orgs = await listUserOrgs(db, userId);
    expect(orgs.length).toBe(1);
    expect(orgs[0].isPersonal).toBe(true);
    expect(orgs[0].role).toBe("admin");

    // Org should have a default drive
    const drives = await listDrives(db, orgs[0].id);
    expect(drives.length).toBe(1);
    expect(drives[0].isDefault).toBe(true);
  });

  test("getUserByApiKey returns user for valid key", async () => {
    const user = await getUserByApiKey(db, apiKey);
    expect(user).not.toBeNull();
    expect(user!.id).toBe(userId);
    expect(user!.email).toBe("alice@example.com");
  });

  test("getUserByApiKey returns null for invalid key", async () => {
    const user = await getUserByApiKey(db, "af_invalid");
    expect(user).toBeNull();
  });

  test("getUserByEmail returns user", async () => {
    const user = await getUserByEmail(db, "alice@example.com");
    expect(user).not.toBeNull();
    expect(user!.id).toBe(userId);
  });

  test("API key is stored as hash, not plaintext", async () => {
    const raw = await db
      .select()
      .from(schema.users)
      .where(require("drizzle-orm").eq(schema.users.id, userId))
      .get();

    expect(raw!.apiKeyHash).not.toBe(apiKey);
    expect(raw!.apiKeyHash).toMatch(/^[0-9a-f]{64}$/); // SHA-256 hex
  });
});

describe("resetApiKey", () => {
  test("issues a fresh key, invalidates the old one, and records an event", async () => {
    const created = await createUser(db, { email: "reset-self@example.com" });
    const orgId = (await listUserOrgs(db, created.user.id)).find((o) => o.isPersonal)!
      .id;
    const oldKey = created.apiKey;

    const result = await resetApiKey(db, {
      userId: created.user.id,
      actorId: created.user.id,
      orgId,
    });

    expect(result.user.id).toBe(created.user.id);
    expect(result.apiKey).toMatch(/^af_[0-9a-f]{64}$/);
    expect(result.apiKey).not.toBe(oldKey);

    expect(await getUserByApiKey(db, oldKey)).toBeNull();
    const byNewKey = await getUserByApiKey(db, result.apiKey);
    expect(byNewKey).not.toBeNull();
    expect(byNewKey!.id).toBe(created.user.id);

    const eventRows = (await db
      .select()
      .from(schema.events)
      .where(require("drizzle-orm").eq(schema.events.resourceId, created.user.id))
      .all())
      .filter((e) => e.type === "api_key_reset");
    expect(eventRows.length).toBe(1);
    expect(eventRows[0].actor).toBe(created.user.id);
    expect(JSON.parse(eventRows[0].metadata!)).toEqual({ method: "self" });
  });

  test("refuses to rotate someone else's primary key", async () => {
    const admin = await createUser(db, { email: "reset-admin@example.com" });
    const orgId = (await listUserOrgs(db, admin.user.id)).find((o) => o.isPersonal)!
      .id;
    const target = await createUser(db, { email: "reset-target@example.com" });

    await expect(resetApiKey(db, { userId: target.user.id, actorId: admin.user.id, orgId })).rejects.toThrow(PermissionDeniedError);
    expect((await getUserByApiKey(db, target.apiKey))?.id).toBe(target.user.id);
  });

  test("throws NotFoundError for an unknown userId", async () => {
    const admin = await createUser(db, { email: "reset-unknown@example.com" });
    const orgId = (await listUserOrgs(db, admin.user.id)).find((o) => o.isPersonal)!
      .id;
    const unknown = "00000000-0000-4000-8000-000000000000";

    await expect(resetApiKey(db, { userId: unknown, actorId: unknown, orgId })).rejects.toThrow(NotFoundError);
  });
});

describe("resetOrgScopedKey", () => {
  test("mints an org-scoped key, replaces the member's scoped keys there, keeps the primary, records an event", async () => {
    const admin = await createUser(db, { email: "scoped-reset-admin@example.com" });
    const orgId = (await createOrg(db, { name: "scoped-reset-org", userId: admin.user.id })).id;
    const otherOrgId = (await createOrg(db, { name: "scoped-reset-other", userId: admin.user.id })).id;
    const target = await createUser(db, { email: "scoped-reset-target@example.com" });
    await inviteToOrg(db, { orgId, email: target.user.email, role: "viewer" });
    await inviteToOrg(db, { orgId: otherOrgId, email: target.user.email, role: "viewer" });
    const before = await createUserApiKey(db, { userId: target.user.id, label: "old", actorId: admin.user.id, scopeOrgId: orgId });
    const elsewhere = await createUserApiKey(db, { userId: target.user.id, label: "other", actorId: admin.user.id, scopeOrgId: otherOrgId });

    const result = await resetOrgScopedKey(db, { userId: target.user.id, actorId: admin.user.id, orgId });

    expect(result.orgId).toBe(orgId);
    expect(await getUserByApiKey(db, result.apiKey)).toMatchObject({ id: target.user.id, scopeOrgId: orgId });
    expect(await getUserByApiKey(db, before.apiKey)).toBeNull();
    expect((await getUserByApiKey(db, elsewhere.apiKey))?.scopeOrgId).toBe(otherOrgId);
    expect(await getUserByApiKey(db, target.apiKey)).toMatchObject({ id: target.user.id, scopeOrgId: null });

    const eventRows = (await db
      .select()
      .from(schema.events)
      .where(require("drizzle-orm").eq(schema.events.resourceId, target.user.id))
      .all())
      .filter((e) => e.type === "api_key_reset");
    expect(eventRows.length).toBe(1);
    expect(eventRows[0].actor).toBe(admin.user.id);
    expect(eventRows[0].orgId).toBe(orgId);
    expect(JSON.parse(eventRows[0].metadata!)).toEqual({ method: "admin", keyId: result.keyId, scopeOrgId: orgId });
  });
});

describe("resetApiKeyOrgless", () => {
  // No CLI/HTTP path can reach this state today (every registration
  // auto-creates a personal org, and its last admin can never be removed —
  // see `removeOrgMember`), so this simulates it directly at the DB layer by
  // stripping the user's org membership after creation, matching the
  // orgless fallback `POST /auth/reset-key` takes when `listUserOrgs`
  // returns zero rows.
  test("rotates the key with no orgId to attach an event to", async () => {
    const created = await createUser(db, { email: "reset-orgless@example.com" });
    const oldKey = created.apiKey;

    await db.delete(schema.orgMembers)
      .where(require("drizzle-orm").eq(schema.orgMembers.userId, created.user.id))
      .run();
    expect((await listUserOrgs(db, created.user.id)).length).toBe(0);

    const result = await resetApiKeyOrgless(db, created.user.id);

    expect(result.apiKey).toMatch(/^af_[0-9a-f]{64}$/);
    expect(result.apiKey).not.toBe(oldKey);
    expect(await getUserByApiKey(db, oldKey)).toBeNull();
    const byNewKey = await getUserByApiKey(db, result.apiKey);
    expect(byNewKey).not.toBeNull();
    expect(byNewKey!.id).toBe(created.user.id);

    // No orgId to attach an api_key_reset event to (events.orgId is a NOT
    // NULL FK) — confirm none was written, matching the documented gap.
    const eventRows = (await db
      .select()
      .from(schema.events)
      .where(require("drizzle-orm").eq(schema.events.resourceId, created.user.id))
      .all())
      .filter((e) => e.type === "api_key_reset");
    expect(eventRows.length).toBe(0);
  });
});

describe("Org & invite flow", () => {
  let aliceId: string;
  let bobId: string;
  let orgId: string;

  beforeAll(async () => {
    const alice = (await getUserByEmail(db, "alice@example.com"))!;
    aliceId = alice.id;
    orgId = (await listUserOrgs(db, aliceId))[0].id;

    const bob = await createUser(db, { email: "bob@example.com" });
    bobId = bob.user.id;
  });

  test("invite user to org as viewer", async () => {
    await inviteToOrg(db, { orgId, email: "bob@example.com", role: "viewer" });

    const bobOrgs = await listUserOrgs(db, bobId);
    expect(bobOrgs.some((o) => o.id === orgId && o.role === "viewer")).toBe(true);
  });

  test("inviteToOrg grants membership on the isDefault drive even when a non-default drive sorts first", async () => {
    // Self-sufficient: fresh org whose FIRST drives row (by insertion order)
    // is non-default. Demote the auto-created default drive, then create a
    // new default one — the old unfiltered "first row" query picks the wrong
    // drive here.
    const ownerId = (await createUser(db, { email: "invite-default-owner@example.com" }))
      .user.id;
    const org = await createOrg(db, { name: "invite-default-org", userId: ownerId });
    const firstDriveId = (await listDrives(db, org.id))[0].id;

    await db.update(schema.drives)
      .set({ isDefault: false })
      .where(require("drizzle-orm").eq(schema.drives.id, firstDriveId))
      .run();
    const realDefault = await createDrive(db, {
      orgId: org.id,
      name: "real-default",
      isDefault: true,
      creatorUserId: ownerId,
    });

    const inviteeId = (await createUser(db, {
      email: "invite-default-peer@example.com",
    })).user.id;
    await inviteToOrg(db, {
      orgId: org.id,
      email: "invite-default-peer@example.com",
      role: "editor",
    });

    // Granted on the isDefault drive — not whichever row happens to come first.
    expect(await getUserDriveRole(db, inviteeId, realDefault.id)).toBe("editor");
    expect(await getUserDriveRole(db, inviteeId, firstDriveId)).toBeNull();
  });
});

describe("RBAC enforcement", () => {
  let aliceId: string;
  let bobId: string;
  let driveId: string;

  beforeAll(async () => {
    aliceId = (await getUserByEmail(db, "alice@example.com"))!.id;
    bobId = (await getUserByEmail(db, "bob@example.com"))!.id;
    const orgs = await listUserOrgs(db, aliceId);
    const drives = await listDrives(db, orgs[0].id);
    driveId = drives[0].id;
  });

  test("admin can do anything", async () => {
    await checkPermission(db, { userId: aliceId, driveId, requiredRole: "admin" });
  });

  test("viewer can read", async () => {
    await checkPermission(db, { userId: bobId, driveId, requiredRole: "viewer" });
  });

  test("viewer cannot write", async () => {
    await expect(checkPermission(db, { userId: bobId, driveId, requiredRole: "editor" })).rejects.toThrow(PermissionDeniedError);
  });

  test("permission denied error includes roles", async () => {
    try {
      await checkPermission(db, { userId: bobId, driveId, requiredRole: "editor" });
      expect(true).toBe(false); // Should not reach here
    } catch (err) {
      expect(err).toBeInstanceOf(PermissionDeniedError);
      const json = (err as PermissionDeniedError).toJSON();
      expect(json.required_role).toBe("editor");
      expect(json.your_role).toBe("viewer");
    }
  });

  test("getRequiredRole maps ops correctly", () => {
    expect(getRequiredRole("cat")).toBe("viewer");
    expect(getRequiredRole("write")).toBe("editor");
    expect(getRequiredRole("unknown")).toBe("admin");
  });

  test("upgrade role allows write", async () => {
    await setDriveMember(db, { driveId, userId: bobId, role: "editor" });
    await checkPermission(db, { userId: bobId, driveId, requiredRole: "editor" });
  });
});

describe("Drive context resolution", () => {
  test("resolves to personal org default drive by default", async () => {
    const userId = (await getUserByEmail(db, "alice@example.com"))!.id;
    const ctx = await resolveContext(db, { userId });

    expect(ctx.orgId).toBeTruthy();
    expect(ctx.driveId).toBeTruthy();
    expect(ctx.role).toBe("admin");
  });

  test("resolves explicit orgId to default drive", async () => {
    const userId = (await getUserByEmail(db, "alice@example.com"))!.id;
    const orgs = await listUserOrgs(db, userId);
    const ctx = await resolveContext(db, { userId, orgId: orgs[0].id });

    expect(ctx.orgId).toBe(orgs[0].id);
    expect(ctx.driveId).toBeTruthy();
  });

  test("resolves explicit driveId", async () => {
    const userId = (await getUserByEmail(db, "alice@example.com"))!.id;
    const orgs = await listUserOrgs(db, userId);
    const drives = await listDrives(db, orgs[0].id);

    const ctx = await resolveContext(db, { userId, driveId: drives[0].id });
    expect(ctx.driveId).toBe(drives[0].id);
  });
});

describe("Context org/drive binding", () => {
  let ownerId: string;
  let personalOrgId: string;
  let secondOrgId: string;
  let secondOrgDriveId: string;

  beforeAll(async () => {
    // Self-sufficient: works standalone under --test-name-pattern.
    ownerId = (await createUser(db, { email: "ctx-owner@example.com" })).user.id;
    personalOrgId = (await listUserOrgs(db, ownerId)).find((o) => o.isPersonal)!.id;

    const secondOrg = await createOrg(db, { name: "ctx-second", userId: ownerId });
    secondOrgId = secondOrg.id;
    secondOrgDriveId = (await listDrives(db, secondOrgId))[0].id;
  });

  test("resolveContext accepts driveId belonging to the given orgId", async () => {
    const ctx = await resolveContext(db, {
      userId: ownerId,
      orgId: secondOrgId,
      driveId: secondOrgDriveId,
    });

    expect(ctx.orgId).toBe(secondOrgId);
    expect(ctx.driveId).toBe(secondOrgDriveId);
  });

  test("resolveContext rejects driveId from another org", async () => {
    await expect(resolveContext(db, {
        userId: ownerId,
        orgId: personalOrgId,
        driveId: secondOrgDriveId,
      })).rejects.toThrow(NotFoundError);
  });

  test("resolveContext rejects unknown driveId", async () => {
    await expect(resolveContext(db, { userId: ownerId, driveId: "no-such-drive" })).rejects.toThrow(NotFoundError);
  });
});

describe("Strict drive membership", () => {
  let aliceId: string;
  let bobId: string;
  let orgId: string;

  beforeAll(async () => {
    // Self-sufficient: works standalone under --test-name-pattern.
    aliceId = (await createUser(db, { email: "strict-owner@example.com" })).user.id;
    bobId = (await createUser(db, { email: "strict-peer@example.com" })).user.id;
    orgId = (await listUserOrgs(db, aliceId)).find((o) => o.isPersonal)!.id;
    // Peer joins the org (and its default drive) as viewer.
    await inviteToOrg(db, { orgId, email: "strict-peer@example.com", role: "viewer" });
  });

  test("newly-created drive has explicit creator membership", async () => {
    const drive = await createDrive(db, {
      orgId,
      name: "with-creator",
      creatorUserId: aliceId,
    });

    expect(await getUserDriveRole(db, aliceId, drive.id)).toBe("admin");

    const visible = await listDrivesForUser(db, orgId, aliceId);
    expect(visible.some((d) => d.id === drive.id)).toBe(true);
  });

  test("drive without any membership rows is visible to no one", async () => {
    const drive = await createDrive(db, { orgId, name: "zero-members" });

    // Not even the org admin can see it via listDrivesForUser — the old
    // "zero members means public" fallback is gone.
    const aliceVisible = await listDrivesForUser(db, orgId, aliceId);
    expect(aliceVisible.some((d) => d.id === drive.id)).toBe(false);

    const bobVisible = await listDrivesForUser(db, orgId, bobId);
    expect(bobVisible.some((d) => d.id === drive.id)).toBe(false);

    // It still exists in the unfiltered org listing.
    const all = await listDrives(db, orgId);
    expect(all.some((d) => d.id === drive.id)).toBe(true);
  });

  test("listDrivesForUser excludes drives where user is not a member", async () => {
    const drive = await createDrive(db, {
      orgId,
      name: "alice-only",
      creatorUserId: aliceId,
    });

    const bobVisible = await listDrivesForUser(db, orgId, bobId);
    expect(bobVisible.some((d) => d.id === drive.id)).toBe(false);

    // Explicit membership makes it visible.
    await setDriveMember(db, { driveId: drive.id, userId: bobId, role: "viewer" });
    const bobVisibleAfter = await listDrivesForUser(db, orgId, bobId);
    expect(bobVisibleAfter.some((d) => d.id === drive.id)).toBe(true);
  });

  test("resolveContext for an inaccessible drive is indistinguishable from a missing drive", async () => {
    // Alice-only drive: bob (org viewer) has no membership row on it.
    const hidden = await createDrive(db, {
      orgId,
      name: "bob-cannot-see",
      creatorUserId: aliceId,
    });

    const capture = async (fn: () => Promise<unknown>): Promise<NotFoundError> => {
      try {
        await fn();
      } catch (err) {
        expect(err).toBeInstanceOf(NotFoundError);
        return err as NotFoundError;
      }
      throw new Error("expected resolveContext to throw");
    };

    const missingId = "00000000-0000-4000-8000-000000000000";
    const missingErr = await capture(() =>
      resolveContext(db, { userId: bobId, driveId: missingId })
    );
    const hiddenErr = await capture(() =>
      resolveContext(db, { userId: bobId, driveId: hidden.id })
    );

    // Byte-identical modulo the caller-supplied driveId (no existence oracle).
    expect(hiddenErr.message).toBe(
      missingErr.message.replaceAll(missingId, hidden.id)
    );
    expect(JSON.stringify(hiddenErr.toJSON())).toBe(
      JSON.stringify(missingErr.toJSON()).replaceAll(missingId, hidden.id)
    );

    // Same holds when the org is pinned (the /orgs/:orgId/ops shape).
    const missingOrgErr = await capture(() =>
      resolveContext(db, { userId: bobId, orgId, driveId: missingId })
    );
    const hiddenOrgErr = await capture(() =>
      resolveContext(db, { userId: bobId, orgId, driveId: hidden.id })
    );
    expect(JSON.stringify(hiddenOrgErr.toJSON())).toBe(
      JSON.stringify(missingOrgErr.toJSON()).replaceAll(missingId, hidden.id)
    );
  });

  test("resolveContext via orgId hides an inaccessible default drive", async () => {
    // Org member with no membership row on the org's default drive: joins via
    // a raw org_members insert (inviteToOrg would grant the drive role).
    const orgOnlyId = (await createUser(db, {
      email: "strict-org-only@example.com",
    })).user.id;
    await db.insert(schema.orgMembers)
      .values({ orgId, userId: orgOnlyId, role: "viewer" })
      .run();

    try {
      await resolveContext(db, { userId: orgOnlyId, orgId });
      expect(true).toBe(false); // Should not reach here
    } catch (err) {
      // NotFound (404), with the same message as an org without a default
      // drive — neither the drive's existence nor its id leaks.
      expect(err).toBeInstanceOf(NotFoundError);
      expect((err as NotFoundError).message).toBe(
        `No default drive for org: ${orgId}`
      );
    }
  });
});

describe("Org and drive authorization helpers", () => {
  let aliceId: string;
  let bobId: string;
  let strangerId: string;
  let orgId: string;
  let driveId: string;

  beforeAll(async () => {
    // Self-sufficient: works standalone under --test-name-pattern.
    aliceId = (await createUser(db, { email: "authz-admin@example.com" })).user.id;
    bobId = (await createUser(db, { email: "authz-viewer@example.com" })).user.id;
    strangerId = (await createUser(db, { email: "authz-stranger@example.com" })).user.id;
    orgId = (await listUserOrgs(db, aliceId)).find((o) => o.isPersonal)!.id;
    driveId = (await listDrives(db, orgId)).find((d) => d.isDefault)!.id;
    // Bob joins the org (and its default drive) as viewer.
    await inviteToOrg(db, { orgId, email: "authz-viewer@example.com", role: "viewer" });
  });

  test("roleAtLeast compares role levels", () => {
    expect(roleAtLeast("admin", "viewer")).toBe(true);
    expect(roleAtLeast("editor", "editor")).toBe(true);
    expect(roleAtLeast("viewer", "editor")).toBe(false);
    expect(roleAtLeast(null, "viewer")).toBe(false);
    expect(roleAtLeast(undefined, "viewer")).toBe(false);
  });

  test("getUserOrgRole returns explicit org role or null", async () => {
    expect(await getUserOrgRole(db, aliceId, orgId)).toBe("admin");
    expect(await getUserOrgRole(db, bobId, orgId)).toBe("viewer");
    expect(await getUserOrgRole(db, strangerId, orgId)).toBeNull();
  });

  test("requireOrgRole passes for sufficient role and returns it", async () => {
    expect(await requireOrgRole(db, { userId: aliceId, orgId, requiredRole: "admin" })).toBe("admin");
    expect(await requireOrgRole(db, { userId: bobId, orgId, requiredRole: "viewer" })).toBe("viewer");
  });

  test("requireOrgRole throws for insufficient role or non-member", async () => {
    await expect(requireOrgRole(db, { userId: bobId, orgId, requiredRole: "admin" })).rejects.toThrow(PermissionDeniedError);

    await expect(requireOrgRole(db, { userId: strangerId, orgId, requiredRole: "viewer" })).rejects.toThrow(PermissionDeniedError);
  });

  test("requireDriveRole returns the actual role on success", async () => {
    expect(
      await requireDriveRole(db, { userId: aliceId, driveId, requiredRole: "editor" })
    ).toBe("admin");
    await expect(requireDriveRole(db, { userId: bobId, driveId, requiredRole: "admin" })).rejects.toThrow(PermissionDeniedError);
  });

  test("requireDriveAdmin passes for explicit drive admin", async () => {
    expect(await requireDriveAdmin(db, { userId: aliceId, driveId })).toBe("admin");
  });

  test("requireDriveAdmin falls back to org admin without drive row", async () => {
    // Alice is org admin; create a drive she has no membership row on.
    const drive = await createDrive(db, { orgId, name: "org-admin-fallback" });
    expect(await getUserDriveRole(db, aliceId, drive.id)).toBeNull();

    expect(await requireDriveAdmin(db, { userId: aliceId, driveId: drive.id })).toBe("admin");
  });

  test("requireDriveAdmin rejects non-admins and unknown drives", async () => {
    // Bob is org viewer and drive viewer — neither satisfies admin.
    await expect(requireDriveAdmin(db, { userId: bobId, driveId })).rejects.toThrow(
      PermissionDeniedError
    );
    await expect(requireDriveAdmin(db, { userId: aliceId, driveId: "no-such-drive" })).rejects.toThrow(NotFoundError);
  });

  test("assertDriveInOrg binds drive to org", async () => {
    const drive = await assertDriveInOrg(db, { driveId, orgId });
    expect(drive.id).toBe(driveId);
    expect(drive.orgId).toBe(orgId);

    const otherOrg = await createOrg(db, { name: "other-org", userId: aliceId });
    await expect(assertDriveInOrg(db, { driveId, orgId: otherOrg.id })).rejects.toThrow(NotFoundError);
    await expect(assertDriveInOrg(db, { driveId: "no-such-drive", orgId })).rejects.toThrow(NotFoundError);
  });
});

describe.skipIf(onPostgres)("Drive membership backfill migration", () => {
  let carolId: string;
  let daveId: string;
  let teamOrgId: string;
  let teamDefaultDriveId: string;
  let legacyDriveId: string;

  beforeAll(async () => {
    carolId = (await createUser(db, { email: "carol@example.com" })).user.id;
    daveId = (await createUser(db, { email: "dave@example.com" })).user.id;

    const teamOrg = await createOrg(db, { name: "carol-team", userId: carolId });
    teamOrgId = teamOrg.id;
    teamDefaultDriveId = (await listDrives(db, teamOrgId)).find((d) => d.isDefault)!.id;

    // Dave joins as org editor (also gets editor on the default drive).
    await inviteToOrg(db, { orgId: teamOrgId, email: "dave@example.com", role: "editor" });

    // Simulate a pre-strict-membership drive: zero member rows.
    legacyDriveId = (await createDrive(db, { orgId: teamOrgId, name: "legacy" })).id;
  });

  test("backfills empty drive members for org admins", async () => {
    // Before backfill: invisible to everyone under strict membership.
    expect(
      (await listDrivesForUser(db, teamOrgId, carolId)).some((d) => d.id === legacyDriveId)
    ).toBe(false);
    expect(await getUserDriveRole(db, carolId, legacyDriveId)).toBeNull();

    // Re-running createDatabase on the same file re-runs migrations.
    createDatabase(TEST_DB);

    // Org admin carol got an explicit admin row; org editor dave did not.
    expect(await getUserDriveRole(db, carolId, legacyDriveId)).toBe("admin");
    expect(await getUserDriveRole(db, daveId, legacyDriveId)).toBeNull();

    expect(
      (await listDrivesForUser(db, teamOrgId, carolId)).some((d) => d.id === legacyDriveId)
    ).toBe(true);
    expect(
      (await listDrivesForUser(db, teamOrgId, daveId)).some((d) => d.id === legacyDriveId)
    ).toBe(false);
  });

  test("backfill does not touch drives that already have members", async () => {
    // Default drive memberships are unchanged: carol admin, dave editor.
    expect(await getUserDriveRole(db, carolId, teamDefaultDriveId)).toBe("admin");
    expect(await getUserDriveRole(db, daveId, teamDefaultDriveId)).toBe("editor");
  });

  test("backfill is idempotent", async () => {
    createDatabase(TEST_DB);

    const rows = await db
      .select()
      .from(schema.driveMembers)
      .where(require("drizzle-orm").eq(schema.driveMembers.driveId, legacyDriveId))
      .all();

    expect(rows.length).toBe(1);
    expect(rows[0].userId).toBe(carolId);
    expect(rows[0].role).toBe("admin");
  });
});

describe("drive-aware invites", () => {
  async function setup(tag: string) {
    const ownerId = (await createUser(db, { email: `${tag}-owner@example.com` })).user.id;
    const org = await createOrg(db, { name: `${tag}-org`, userId: ownerId });
    const defaultId = (await listDrives(db, org.id))[0].id;
    const work = await createDrive(db, { orgId: org.id, name: "work", creatorUserId: ownerId });
    const ledger = await createDrive(db, { orgId: org.id, name: "ledger", creatorUserId: ownerId });
    const peerId = (await createUser(db, { email: `${tag}-peer@example.com` })).user.id;
    return { ownerId, orgId: org.id, defaultId, workId: work.id, ledgerId: ledger.id, peerId };
  }

  test("without drives grants only the default drive with the org role", async () => {
    const t = await setup("inv-default");
    const result = await inviteToOrg(db, { orgId: t.orgId, email: "inv-default-peer@example.com", role: "editor" });
    expect(result).toEqual({
      status: "added",
      userId: t.peerId,
      email: "inv-default-peer@example.com",
      orgRole: "editor",
      drives: [{ driveId: t.defaultId, role: "editor" }],
    });
    expect((await listDrivesForUser(db, t.orgId, t.peerId)).map((d) => d.id)).toEqual([t.defaultId]);
  });

  test("drives: [] adds org membership with no drive rows", async () => {
    const t = await setup("inv-empty");
    await inviteToOrg(db, { orgId: t.orgId, email: "inv-empty-peer@example.com", role: "viewer", drives: [] });
    expect(await getUserOrgRole(db, t.peerId, t.orgId)).toBe("viewer");
    expect(await listDrivesForUser(db, t.orgId, t.peerId)).toEqual([]);
  });

  test("grants each listed drive with its own role", async () => {
    const t = await setup("inv-grants");
    await inviteToOrg(db, {
      orgId: t.orgId,
      email: "inv-grants-peer@example.com",
      role: "viewer",
      drives: [
        { driveId: t.workId, role: "editor" },
        { driveId: t.ledgerId, role: "viewer" },
      ],
    });
    expect(await getUserDriveRole(db, t.peerId, t.workId)).toBe("editor");
    expect(await getUserDriveRole(db, t.peerId, t.ledgerId)).toBe("viewer");
    expect(await getUserDriveRole(db, t.peerId, t.defaultId)).toBeNull();
  });

  test("a foreign-org drive id is rejected and nothing is written", async () => {
    const t = await setup("inv-foreign");
    const other = await setup("inv-foreign-other");
    await expect(inviteToOrg(db, {
        orgId: t.orgId,
        email: "inv-foreign-peer@example.com",
        role: "viewer",
        drives: [
          { driveId: t.workId, role: "viewer" },
          { driveId: other.workId, role: "viewer" },
        ],
      })).rejects.toThrow(NotFoundError);
    expect(await getUserOrgRole(db, t.peerId, t.orgId)).toBeNull();
    expect(await getUserDriveRole(db, t.peerId, t.workId)).toBeNull();
  });

  test("email match ignores case and surrounding whitespace", async () => {
    const t = await setup("inv-case");
    const result = await inviteToOrg(db, { orgId: t.orgId, email: "  INV-Case-Peer@Example.com ", role: "viewer" });
    expect(result).toMatchObject({ status: "added", userId: t.peerId });
  });

  test("an unknown email is a NotFoundError", async () => {
    const t = await setup("inv-unknown");
    await expect(inviteToOrg(db, { orgId: t.orgId, email: "inv-nobody@example.com", role: "viewer" })).rejects.toThrow(NotFoundError);
  });

  test("addDriveMember requires org membership and raises, never lowers, the role", async () => {
    const t = await setup("add-drive");
    const msg = "Not a member of this org";
    await expect(addDriveMember(db, { orgId: t.orgId, driveId: t.workId, email: "add-drive-peer@example.com", role: "viewer" })).rejects.toThrow(msg);
    await expect(addDriveMember(db, { orgId: t.orgId, driveId: t.workId, email: "add-nobody@example.com", role: "viewer" })).rejects.toThrow(msg);

    await inviteToOrg(db, { orgId: t.orgId, email: "add-drive-peer@example.com", role: "viewer", drives: [] });
    const first = await addDriveMember(db, { orgId: t.orgId, driveId: t.workId, email: "Add-Drive-Peer@example.com", role: "editor" });
    expect(first.created).toBe(true);
    const second = await addDriveMember(db, { orgId: t.orgId, driveId: t.workId, userId: t.peerId, role: "viewer" });
    expect(second.created).toBe(false);
    expect(second.role).toBe("editor");
    expect(await getUserDriveRole(db, t.peerId, t.workId)).toBe("editor");
  });

  describe("case-variant accounts", () => {
    async function variants(tag: string) {
      const t = await setup(tag);
      const upperId = (await createUser(db, { email: `Twin-${tag}@example.com` })).user.id;
      const lowerId = (await createUser(db, { email: `twin-${tag}@example.com` })).user.id;
      return { ...t, upperId, lowerId };
    }

    function rowsFor(t: { orgId: string; workId: string; upperId: string; lowerId: string }) {
      return Promise.all([t.upperId, t.lowerId].flatMap((id) => [
        getUserOrgRole(db, id, t.orgId),
        getUserDriveRole(db, id, t.workId),
      ]));
    }

    test("inviteToOrg: the exact email picks its own account", async () => {
      const t = await variants("inv-twin-exact");
      const result = await inviteToOrg(db, {
        orgId: t.orgId,
        email: " twin-inv-twin-exact@example.com ",
        role: "admin",
        drives: [{ driveId: t.workId, role: "admin" }],
      });
      expect(result).toMatchObject({ status: "added", userId: t.lowerId });
      expect(await getUserOrgRole(db, t.upperId, t.orgId)).toBeNull();
      expect(await getUserDriveRole(db, t.upperId, t.workId)).toBeNull();
    });

    test("inviteToOrg: a casing that matches both accounts is rejected with no writes", async () => {
      const t = await variants("inv-twin-ambig");
      await expect(inviteToOrg(db, {
          orgId: t.orgId,
          email: "TWIN-INV-TWIN-AMBIG@example.com",
          role: "admin",
          drives: [{ driveId: t.workId, role: "admin" }],
        })).rejects.toThrow(ValidationError);
      expect(await rowsFor(t)).toEqual([null, null, null, null]);
    });

    test("addDriveMember: the exact email picks its own account", async () => {
      const t = await variants("add-twin-exact");
      await inviteToOrg(db, { orgId: t.orgId, email: `Twin-add-twin-exact@example.com`, role: "viewer", drives: [] });
      await inviteToOrg(db, { orgId: t.orgId, email: `twin-add-twin-exact@example.com`, role: "viewer", drives: [] });
      const result = await addDriveMember(db, {
        orgId: t.orgId,
        driveId: t.workId,
        email: "Twin-add-twin-exact@example.com",
        role: "admin",
      });
      expect(result.userId).toBe(t.upperId);
      expect(await getUserDriveRole(db, t.lowerId, t.workId)).toBeNull();
    });

    test("addDriveMember: a casing that matches two org members is rejected with no writes", async () => {
      const t = await variants("add-twin-ambig");
      await inviteToOrg(db, { orgId: t.orgId, email: `Twin-add-twin-ambig@example.com`, role: "viewer", drives: [] });
      await inviteToOrg(db, { orgId: t.orgId, email: `twin-add-twin-ambig@example.com`, role: "viewer", drives: [] });
      await expect(addDriveMember(db, { orgId: t.orgId, driveId: t.workId, email: "TWIN-ADD-TWIN-AMBIG@example.com", role: "admin" })).rejects.toThrow(ValidationError);
      expect(await getUserDriveRole(db, t.upperId, t.workId)).toBeNull();
      expect(await getUserDriveRole(db, t.lowerId, t.workId)).toBeNull();
    });

    test("addDriveMember: ambiguity involving a non-member stays a uniform 404", async () => {
      const t = await variants("add-twin-hidden");
      await inviteToOrg(db, { orgId: t.orgId, email: `Twin-add-twin-hidden@example.com`, role: "viewer", drives: [] });
      await expect(addDriveMember(db, { orgId: t.orgId, driveId: t.workId, email: "TWIN-ADD-TWIN-HIDDEN@example.com", role: "admin" })).rejects.toThrow(NotFoundError);
      // The exact email of the outsider is the same 404, never the member.
      await expect(addDriveMember(db, { orgId: t.orgId, driveId: t.workId, email: "twin-add-twin-hidden@example.com", role: "admin" })).rejects.toThrow(NotFoundError);
      expect(await getUserDriveRole(db, t.upperId, t.workId)).toBeNull();
      expect(await getUserDriveRole(db, t.lowerId, t.workId)).toBeNull();
    });
  });

  test("listManageableDrives: org admin sees all drives, drive admin sees their own", async () => {
    const t = await setup("manageable");
    await inviteToOrg(db, {
      orgId: t.orgId,
      email: "manageable-peer@example.com",
      role: "viewer",
      drives: [
        { driveId: t.workId, role: "admin" },
        { driveId: t.ledgerId, role: "editor" },
      ],
    });
    await db.delete(schema.driveMembers)
      .where(require("drizzle-orm").and(
        require("drizzle-orm").eq(schema.driveMembers.driveId, t.ledgerId),
        require("drizzle-orm").eq(schema.driveMembers.userId, t.ownerId)
      ))
      .run();

    const owner = await listManageableDrives(db, t.orgId, t.ownerId);
    expect(owner.map((d) => d.id).sort()).toEqual([t.defaultId, t.workId, t.ledgerId].sort());
    expect(owner.find((d) => d.id === t.ledgerId)!.myRole).toBeNull();

    expect(await listManageableDrives(db, t.orgId, t.peerId)).toEqual([
      { id: t.workId, name: "work", isDefault: false, myRole: "admin" },
    ]);
  });
});

describe("last drive admin guard", () => {
  async function setup(tag: string) {
    const ownerId = (await createUser(db, { email: `${tag}-owner@example.com` })).user.id;
    const org = await createOrg(db, { name: `${tag}-org`, userId: ownerId });
    const drive = await createDrive(db, { orgId: org.id, name: "work", creatorUserId: ownerId });
    const peerId = (await createUser(db, { email: `${tag}-peer@example.com` })).user.id;
    return { ownerId, peerId, orgId: org.id, driveId: drive.id };
  }

  test("demoting the only admin is refused and keeps the role", async () => {
    const t = await setup("lda-demote");
    await expect(updateDriveMemberRole(db, { driveId: t.driveId, userId: t.ownerId, role: "editor" })).rejects.toThrow(
      ValidationError
    );
    expect(await getUserDriveRole(db, t.ownerId, t.driveId)).toBe("admin");
    // Re-saving the admin role is not a demotion.
    await updateDriveMemberRole(db, { driveId: t.driveId, userId: t.ownerId, role: "admin" });
  });

  test("removing the only admin is refused and keeps the membership", async () => {
    const t = await setup("lda-remove");
    await expect(removeDriveMember(db, { driveId: t.driveId, userId: t.ownerId })).rejects.toThrow(ValidationError);
    expect(await getUserDriveRole(db, t.ownerId, t.driveId)).toBe("admin");
  });

  test("a second admin lifts the guard", async () => {
    const t = await setup("lda-two");
    await setDriveMember(db, { driveId: t.driveId, userId: t.peerId, role: "admin" });
    await updateDriveMemberRole(db, { driveId: t.driveId, userId: t.ownerId, role: "viewer" });
    expect(await getUserDriveRole(db, t.ownerId, t.driveId)).toBe("viewer");
    await expect(removeDriveMember(db, { driveId: t.driveId, userId: t.peerId })).rejects.toThrow(ValidationError);
    await removeDriveMember(db, { driveId: t.driveId, userId: t.ownerId });
    expect(await getUserDriveRole(db, t.ownerId, t.driveId)).toBeNull();
  });

  test("removing an org member is refused while they are the only admin of a drive, and writes nothing", async () => {
    const t = await setup("lda-cascade");
    // Peer is an org editor who solely administers a second drive, and a viewer on the first.
    await inviteToOrg(db, { orgId: t.orgId, email: "lda-cascade-peer@example.com", role: "editor", drives: [] });
    const own = await createDrive(db, { orgId: t.orgId, name: "peer-own", creatorUserId: t.peerId });
    await setDriveMember(db, { driveId: t.driveId, userId: t.peerId, role: "viewer" });

    let message = "";
    try {
      await removeOrgMember(db, { orgId: t.orgId, userId: t.peerId });
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      message = (err as Error).message;
    }
    // The refusal names the blocking drive (name and id), not the drive they only view.
    expect(message).toContain(`"peer-own" (${own.id})`);
    expect(message).not.toContain(t.driveId);
    expect(await getUserOrgRole(db, t.peerId, t.orgId)).toBe("editor");
    expect(await getUserDriveRole(db, t.peerId, t.driveId)).toBe("viewer");
    expect(await getUserDriveRole(db, t.peerId, own.id)).toBe("admin");

    await setDriveMember(db, { driveId: own.id, userId: t.ownerId, role: "admin" });
    await removeOrgMember(db, { orgId: t.orgId, userId: t.peerId });
    expect(await getUserOrgRole(db, t.peerId, t.orgId)).toBeNull();
  });

  test("the org-member refusal names every drive that blocks it", async () => {
    const t = await setup("lda-multi");
    await inviteToOrg(db, { orgId: t.orgId, email: "lda-multi-peer@example.com", role: "editor", drives: [] });
    const a = await createDrive(db, { orgId: t.orgId, name: "alpha", creatorUserId: t.peerId });
    const b = await createDrive(db, { orgId: t.orgId, name: "beta", creatorUserId: t.peerId });
    const shared = await createDrive(db, { orgId: t.orgId, name: "shared", creatorUserId: t.peerId });
    await setDriveMember(db, { driveId: shared.id, userId: t.ownerId, role: "admin" });

    let message = "";
    try {
      await removeOrgMember(db, { orgId: t.orgId, userId: t.peerId });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(`"alpha" (${a.id})`);
    expect(message).toContain(`"beta" (${b.id})`);
    expect(message).not.toContain(shared.id);
    expect(await getUserDriveRole(db, t.peerId, a.id)).toBe("admin");
    expect(await getUserDriveRole(db, t.peerId, b.id)).toBe("admin");
    expect(await getUserDriveRole(db, t.peerId, shared.id)).toBe("admin");
  });

  test("the single-drive refusal names the drive", async () => {
    const t = await setup("lda-name");
    await expect(removeDriveMember(db, { driveId: t.driveId, userId: t.ownerId })).rejects.toThrow(
      `"work" (${t.driveId})`
    );
  });

  // Two connections to one file stand in for two processes. A deferred
  // transaction would let both read "two admins" and then both demote; the
  // write lock taken before the count makes the second one wait and re-read.
  describe.skipIf(onPostgres)("across connections to the same database file", () => {
    const FILE = join(tmpdir(), `agent-fs-lda-race-${Date.now()}.db`);
    let a: ReturnType<typeof createDatabase>;
    let b: DB;

    beforeAll(() => {
      a = createDatabase(FILE);
      b = createDatabase(FILE);
    });
    afterAll(() => {
      for (const ext of ["", "-wal", "-shm"]) {
        try {
          unlinkSync(FILE + ext);
        } catch {}
      }
    });

    async function twoAdmins(tag: string) {
      const x = (await createUser(a, { email: `${tag}-x@example.com` })).user.id;
      const y = (await createUser(a, { email: `${tag}-y@example.com` })).user.id;
      const org = await createOrg(a, { name: `${tag}-org`, userId: x });
      const drive = await createDrive(a, { orgId: org.id, name: "work", creatorUserId: x });
      await setDriveMember(a, { driveId: drive.id, userId: y, role: "admin" });
      return { x, y, driveId: drive.id };
    }

    test("a second process waits for the write lock, re-reads the count, and is refused", async () => {
      const t = await twoAdmins("race-lock");
      const drivesModule = join(import.meta.dir, "..", "drives.ts");
      const dbModule = join(import.meta.dir, "..", "..", "db", "index.ts");
      const child = Bun.spawn(
        [
          "bun",
          "-e",
          `import { createDatabase } from ${JSON.stringify(dbModule)};
           import { updateDriveMemberRole } from ${JSON.stringify(drivesModule)};
           const db = createDatabase(${JSON.stringify(FILE)});
           console.log("READY");
           for await (const _ of console) break; // wait for the parent's go-ahead
           try {
             await updateDriveMemberRole(db, { driveId: ${JSON.stringify(t.driveId)}, userId: ${JSON.stringify(t.x)}, role: "viewer" });
             console.log("RESULT ok");
           } catch (e) { console.log("RESULT " + e.constructor.name + ": " + e.message); }`,
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "pipe" }
      );
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let out = "";
      while (!out.includes("READY")) {
        const { value, done } = await reader.read();
        if (done) break;
        out += decoder.decode(value);
      }
      // Process A is mid-demotion: it holds the write lock, between its count and its write.
      a.$client.exec("BEGIN IMMEDIATE");
      try {
        // Release the child; its demotion must block on the lock rather than read a stale count.
        child.stdin.write("go\n");
        child.stdin.flush();
        await new Promise((r) => setTimeout(r, 500));
        a.$client.exec(
          `UPDATE drive_members SET role = 'viewer' WHERE drive_id = '${t.driveId}' AND user_id = '${t.y}'`
        );
        a.$client.exec("COMMIT");
      } catch (err) {
        a.$client.exec("ROLLBACK");
        throw err;
      }
      child.stdin.end();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        out += decoder.decode(value);
      }
      await child.exited;
      // The child re-read one admin (itself) under the lock and refused; it did not fail on a stale snapshot.
      expect(out).toContain("RESULT ValidationError");
      expect(await getUserDriveRole(a, t.x, t.driveId)).toBe("admin");
    });

    test("sequential cross-demotions from two connections leave one admin", async () => {
      const t = await twoAdmins("race-cross");
      await updateDriveMemberRole(a, { driveId: t.driveId, userId: t.y, role: "viewer" });
      // B saw two admins before A committed; its transaction re-reads under the lock.
      await expect(updateDriveMemberRole(b, { driveId: t.driveId, userId: t.x, role: "viewer" })).rejects.toThrow(
        ValidationError
      );
      expect(await getUserDriveRole(a, t.x, t.driveId)).toBe("admin");
    });
  });
});
