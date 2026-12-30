import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { schema } from "../../db/index.js";
import { createTestDb } from "../../test-utils.js";
import type { DB } from "../../db/index.js";
import { createUser } from "../users.js";
import { addDriveMember, createOrg, inviteToOrg, removeOrgMember, updateOrgMemberRole } from "../orgs.js";
import { createDrive, setDriveMember } from "../drives.js";
import { getUserDriveRole, getUserOrgRole } from "../rbac.js";
import {
  acceptInvite,
  createPendingInvite,
  getInvitePreview,
  hashInviteToken,
  inviteAcceptUrl,
  listInvites,
  parseInviteToken,
  revokeInvite,
} from "../invites.js";
import type { PendingInviteResult } from "../invites.js";
import type { DriveGrant } from "../orgs.js";
import { NotFoundError, PermissionDeniedError, ValidationError } from "../../errors.js";

const TEST_DB = join(tmpdir(), `agent-fs-invites-test-${Date.now()}.db`);
let db: DB;

beforeAll(() => {
  db = createTestDb(TEST_DB);
}, 30_000);

afterAll(() => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(TEST_DB + suffix);
    } catch {}
  }
});

async function setup(tag: string) {
  const adminId = (await createUser(db, { email: `${tag}-admin@example.com` })).user.id;
  const org = await createOrg(db, { name: `${tag}-org`, userId: adminId });
  const workId = (await createDrive(db, { orgId: org.id, name: "work", creatorUserId: adminId })).id;
  const ledgerId = (await createDrive(db, { orgId: org.id, name: "ledger", creatorUserId: adminId })).id;
  return { adminId, orgId: org.id, workId, ledgerId };
}

async function invitePending(
  t: Awaited<ReturnType<typeof setup>>,
  email: string,
  drives: DriveGrant[] = [
    { driveId: t.workId, role: "editor" },
    { driveId: t.ledgerId, role: "viewer" },
  ]
): Promise<PendingInviteResult> {
  const result = await inviteToOrg(db, { orgId: t.orgId, email, role: "viewer", drives, invitedBy: t.adminId });
  expect(result.status).toBe("pending");
  return result as PendingInviteResult;
}

function inviteRow(id: string) {
  return db.select().from(schema.orgInvites).where(eq(schema.orgInvites.id, id)).get()!;
}

describe("pending invites", () => {
  test("an unknown email gets a pending invite; only the token hash is stored", async () => {
    const t = await setup("pend-store");
    const invite = await invitePending(t, "  Pend-Store-New@Example.com ");

    expect(invite.email).toBe("pend-store-new@example.com");
    expect(invite.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = await inviteRow(invite.inviteId);
    expect(row!.tokenHash).toBe(hashInviteToken(invite.token));
    expect(JSON.stringify(row)).not.toContain(invite.token);
    expect(row!.email).toBe("pend-store-new@example.com");
    expect(row!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);
  });

  test("without invitedBy an unknown email still throws NotFoundError", async () => {
    const t = await setup("pend-noinviter");
    await expect(inviteToOrg(db, { orgId: t.orgId, email: "pend-noinviter-new@example.com", role: "viewer" })).rejects.toThrow(NotFoundError);
  });

  test("a foreign drive is rejected before any invite is written", async () => {
    const t = await setup("pend-foreign");
    const other = await setup("pend-foreign-other");
    await expect(invitePending(t, "pend-foreign-new@example.com", [{ driveId: other.workId, role: "viewer" }])).rejects.toThrow(
      NotFoundError
    );
    expect(await listInvites(db, t.orgId)).toEqual([]);
  });

  test("a drive listed twice keeps its place and its last role; the first unknown drive is reported", async () => {
    const t = await setup("pend-repeat");
    const grants: DriveGrant[] = [
      { driveId: t.ledgerId, role: "admin" },
      { driveId: t.workId, role: "viewer" },
      { driveId: t.ledgerId, role: "viewer" },
    ];
    expect((await invitePending(t, "pend-repeat-new@example.com", grants)).drives).toEqual([
      { driveId: t.ledgerId, role: "viewer" },
      { driveId: t.workId, role: "viewer" },
    ]);
    const unknown = ["no-1", "no-2", "no-1"].map((driveId): DriveGrant => ({ driveId, role: "viewer" }));
    await expect(invitePending(t, "pend-repeat-new@example.com", [...grants, ...unknown])).rejects.toThrow(
      "Drive not found in org: no-1"
    );
  });

  test("drives omitted stores the default drive with the org role", async () => {
    const t = await setup("pend-default");
    const result = await inviteToOrg(db, {
      orgId: t.orgId,
      email: "pend-default-new@example.com",
      role: "editor",
      invitedBy: t.adminId,
    });
    expect(result.drives).toHaveLength(1);
    expect(result.drives[0].role).toBe("editor");
  });

  test("a second invite to the same email revokes the first", async () => {
    const t = await setup("pend-replace");
    const first = await invitePending(t, "pend-replace-new@example.com");
    const second = await invitePending(t, "PEND-replace-new@example.com", [{ driveId: t.workId, role: "admin" }]);

    expect((await inviteRow(first.inviteId))!.revokedAt).not.toBeNull();
    expect((await listInvites(db, t.orgId)).map((i) => i.id)).toEqual([second.inviteId]);
    await expect(getInvitePreview(db, first.token)).rejects.toThrow(NotFoundError);
  });

  test("preview shows org, inviter, email, drive names and expiry", async () => {
    const t = await setup("pend-preview");
    const invite = await invitePending(t, "pend-preview-new@example.com");
    const preview = await getInvitePreview(db, invite.token);
    expect(preview).toMatchObject({
      orgId: t.orgId,
      orgName: "pend-preview-org",
      invitedBy: "pend-preview-admin@example.com",
      email: "pend-preview-new@example.com",
      drives: [
        { driveId: t.workId, name: "work", role: "editor" },
        { driveId: t.ledgerId, name: "ledger", role: "viewer" },
      ],
    });
  });

  test("accept applies the org role and exactly the granted drives", async () => {
    const t = await setup("pend-accept");
    const invite = await invitePending(t, "pend-accept-new@example.com");
    const userId = (await createUser(db, { email: "Pend-Accept-New@example.com" })).user.id;

    const result = await acceptInvite(db, { token: invite.token, userId });

    expect(result).toMatchObject({ orgId: t.orgId, role: "viewer", skippedDrives: [] });
    expect(await getUserOrgRole(db, userId, t.orgId)).toBe("viewer");
    expect(await getUserDriveRole(db, userId, t.workId)).toBe("editor");
    expect(await getUserDriveRole(db, userId, t.ledgerId)).toBe("viewer");
    expect(await inviteRow(invite.inviteId)).toMatchObject({ acceptedBy: userId });
    expect(await listInvites(db, t.orgId)).toEqual([]);
  });

  test("a reused token fails", async () => {
    const t = await setup("pend-reuse");
    const invite = await invitePending(t, "pend-reuse-new@example.com");
    const userId = (await createUser(db, { email: "pend-reuse-new@example.com" })).user.id;
    await acceptInvite(db, { token: invite.token, userId });
    await expect(acceptInvite(db, { token: invite.token, userId })).rejects.toThrow(NotFoundError);
  });

  test("a wrong email fails and leaves the invite usable", async () => {
    const t = await setup("pend-wrong");
    const invite = await invitePending(t, "pend-wrong-new@example.com");
    const otherId = (await createUser(db, { email: "pend-wrong-other@example.com" })).user.id;

    await expect(acceptInvite(db, { token: invite.token, userId: otherId })).rejects.toThrow(PermissionDeniedError);
    expect(await getUserOrgRole(db, otherId, t.orgId)).toBeNull();
    expect(await getUserDriveRole(db, otherId, t.workId)).toBeNull();
    expect((await getInvitePreview(db, invite.token)).email).toBe("pend-wrong-new@example.com");
  });

  test("a case variant cannot accept when the exact account exists", async () => {
    const t = await setup("pend-case-exact");
    const invite = await invitePending(t, "pend-case-exact@example.com");
    const exactId = (await createUser(db, { email: "pend-case-exact@example.com" })).user.id;
    const variantId = (await createUser(db, { email: "PEND-case-exact@example.com" })).user.id;

    await expect(acceptInvite(db, { token: invite.token, userId: variantId })).rejects.toThrow(PermissionDeniedError);
    expect(await getUserOrgRole(db, variantId, t.orgId)).toBeNull();
    await acceptInvite(db, { token: invite.token, userId: exactId });
    expect(await getUserOrgRole(db, exactId, t.orgId)).toBe("viewer");
  });

  test("several case variants and no exact account is ambiguous and refused", async () => {
    const t = await setup("pend-case-amb");
    const invite = await invitePending(t, "pend-case-amb@example.com");
    const upperId = (await createUser(db, { email: "PEND-case-amb@example.com" })).user.id;
    const mixedId = (await createUser(db, { email: "Pend-Case-Amb@example.com" })).user.id;

    for (const userId of [upperId, mixedId]) {
      await expect(acceptInvite(db, { token: invite.token, userId })).rejects.toThrow(ValidationError);
      expect(await getUserOrgRole(db, userId, t.orgId)).toBeNull();
    }
    expect((await getInvitePreview(db, invite.token)).email).toBe("pend-case-amb@example.com");
  });

  test("a sole case-variant account accepts", async () => {
    const t = await setup("pend-case-sole");
    const invite = await invitePending(t, "pend-case-sole@example.com");
    const userId = (await createUser(db, { email: "PEND-Case-Sole@example.com" })).user.id;

    await acceptInvite(db, { token: invite.token, userId });
    expect(await getUserOrgRole(db, userId, t.orgId)).toBe("viewer");
  });

  test("an expired invite fails", async () => {
    const t = await setup("pend-expired");
    const invite = await invitePending(t, "pend-expired-new@example.com");
    await db.update(schema.orgInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.orgInvites.id, invite.inviteId))
      .run();
    const userId = (await createUser(db, { email: "pend-expired-new@example.com" })).user.id;

    await expect(acceptInvite(db, { token: invite.token, userId })).rejects.toThrow(NotFoundError);
    await expect(getInvitePreview(db, invite.token)).rejects.toThrow(NotFoundError);
    expect(await listInvites(db, t.orgId)).toMatchObject([{ id: invite.inviteId, expired: true }]);
    expect(await getUserOrgRole(db, userId, t.orgId)).toBeNull();
  });

  test("a revoked invite fails; revoking twice or from another org is a 404", async () => {
    const t = await setup("pend-revoke");
    const other = await setup("pend-revoke-other");
    const invite = await invitePending(t, "pend-revoke-new@example.com");

    await expect(revokeInvite(db, { orgId: other.orgId, inviteId: invite.inviteId })).rejects.toThrow(NotFoundError);
    await revokeInvite(db, { orgId: t.orgId, inviteId: invite.inviteId });
    await expect(revokeInvite(db, { orgId: t.orgId, inviteId: invite.inviteId })).rejects.toThrow(NotFoundError);

    const userId = (await createUser(db, { email: "pend-revoke-new@example.com" })).user.id;
    await expect(acceptInvite(db, { token: invite.token, userId })).rejects.toThrow(NotFoundError);
  });

  test("unknown, expired and revoked tokens fail with the same message", async () => {
    const t = await setup("pend-same");
    const revoked = await invitePending(t, "pend-same-a@example.com");
    await revokeInvite(db, { orgId: t.orgId, inviteId: revoked.inviteId });
    const messages = await Promise.all([revoked.token, "A".repeat(43), "not-a-token"].map((token) =>
      getInvitePreview(db, token).then(() => "no error", (err: Error) => err.message)));
    expect(new Set(messages).size).toBe(1);
  });

  test("drives deleted after the invite are skipped and reported", async () => {
    const t = await setup("pend-deleted");
    const invite = await invitePending(t, "pend-deleted-new@example.com");
    await db.delete(schema.driveMembers).where(eq(schema.driveMembers.driveId, t.ledgerId)).run();
    await db.delete(schema.drives).where(eq(schema.drives.id, t.ledgerId)).run();
    const userId = (await createUser(db, { email: "pend-deleted-new@example.com" })).user.id;

    const result = await acceptInvite(db, { token: invite.token, userId });
    expect(result.drives).toEqual([{ driveId: t.workId, role: "editor" }]);
    expect(result.skippedDrives).toEqual([t.ledgerId]);
  });

  test("an existing account gets a pending invite and joins only by accepting", async () => {
    const t = await setup("pend-existing");
    const userId = (await createUser(db, { email: "pend-existing-user@example.com" })).user.id;
    const invite = await invitePending(t, "pend-existing-user@example.com");
    expect(await getUserOrgRole(db, userId, t.orgId)).toBeNull();
    expect(await getUserDriveRole(db, userId, t.workId)).toBeNull();

    await acceptInvite(db, { token: invite.token, userId });
    expect(await getUserOrgRole(db, userId, t.orgId)).toBe("viewer");
    expect(await getUserDriveRole(db, userId, t.workId)).toBe("editor");
  });

  test("inviting after the person registers replaces the earlier link", async () => {
    const t = await setup("pend-direct");
    const first = await invitePending(t, "pend-direct-new@example.com");
    await createUser(db, { email: "pend-direct-new@example.com" });
    const second = await invitePending(t, "pend-direct-new@example.com");
    expect((await inviteRow(first.inviteId))!.revokedAt).not.toBeNull();
    expect((await inviteRow(second.inviteId))!.revokedAt).toBeNull();
  });

  test("inviting someone already in the org adds the grants at once and revokes an open link", async () => {
    const t = await setup("pend-member");
    const userId = (await createUser(db, { email: "pend-member-user@example.com" })).user.id;
    const first = await invitePending(t, "pend-member-user@example.com", []);
    await acceptInvite(db, { token: first.token, userId });
    // An open link can still exist for a member, e.g. one created before they joined.
    const open = await createPendingInvite(db, {
      orgId: t.orgId,
      email: "pend-member-user@example.com",
      role: "viewer",
      drives: [],
      invitedBy: t.adminId,
    });

    const result = await inviteToOrg(db, {
      orgId: t.orgId,
      email: "pend-member-user@example.com",
      role: "editor",
      drives: [{ driveId: t.ledgerId, role: "editor" }],
      invitedBy: t.adminId,
    });
    expect(result.status).toBe("added");
    expect(await getUserOrgRole(db, userId, t.orgId)).toBe("editor");
    expect(await getUserDriveRole(db, userId, t.ledgerId)).toBe("editor");
    expect((await inviteRow(open.inviteId))!.revokedAt).not.toBeNull();
  });
});

describe("an open invite lasts as long as its creator's admin role", () => {
  async function secondAdmin(tag: string) {
    const t = await setup(tag);
    const email = `${tag}-second@example.com`;
    const secondId = (await createUser(db, { email })).user.id;
    await inviteToOrg(db, { orgId: t.orgId, email, role: "admin", drives: [] });
    return { ...t, secondId };
  }

  const openIds = async (orgId: string) => (await listInvites(db, orgId)).map((i) => i.id);

  test("a demotion revokes the creator's open invites only, and a later promotion does not restore them", async () => {
    const t = await secondAdmin("inviter-demoted");
    const theirs = await invitePending({ ...t, adminId: t.secondId }, "inviter-demoted-a@example.com");
    const others = await invitePending(t, "inviter-demoted-b@example.com");

    await updateOrgMemberRole(db, { orgId: t.orgId, userId: t.secondId, role: "editor" });
    expect(await openIds(t.orgId)).toEqual([others.inviteId]);

    await updateOrgMemberRole(db, { orgId: t.orgId, userId: t.secondId, role: "admin" });
    await expect(getInvitePreview(db, theirs.token)).rejects.toThrow(NotFoundError);
    expect((await getInvitePreview(db, others.token)).orgId).toBe(t.orgId);
  });

  test("a removal revokes the creator's invites in that org and leaves those in their other orgs", async () => {
    const t = await secondAdmin("inviter-removed");
    await invitePending({ ...t, adminId: t.secondId }, "inviter-removed-a@example.com");
    const elsewhere = await createOrg(db, { name: "inviter-removed-elsewhere", userId: t.secondId });
    const kept = await inviteToOrg(db, {
      orgId: elsewhere.id,
      email: "inviter-removed-b@example.com",
      role: "viewer",
      invitedBy: t.secondId,
    });
    if (kept.status !== "pending") throw new Error("expected pending");

    await removeOrgMember(db, { orgId: t.orgId, userId: t.secondId });
    expect(await openIds(t.orgId)).toEqual([]);
    expect(await openIds(elsewhere.id)).toEqual([kept.inviteId]);
  });

  test("an invite stored after its creator stopped being an admin has no preview and cannot be accepted", async () => {
    const t = await secondAdmin("inviter-late");
    const email = "inviter-late-new@example.com";
    const userId = (await createUser(db, { email })).user.id;
    await updateOrgMemberRole(db, { orgId: t.orgId, userId: t.secondId, role: "viewer" });
    const late = await createPendingInvite(db, {
      orgId: t.orgId,
      email,
      role: "viewer",
      drives: [],
      invitedBy: t.secondId,
    });

    await expect(getInvitePreview(db, late.token)).rejects.toThrow(NotFoundError);
    await expect(acceptInvite(db, { token: late.token, userId })).rejects.toThrow(NotFoundError);
    expect(await getUserOrgRole(db, userId, t.orgId)).toBeNull();
  });
});

describe("grants never lower an existing role", () => {
  // A client reads the member list, then writes. Whoever is promoted in between
  // must survive the write, so the tests promote first and write second.
  async function promoted(tag: string) {
    const t = await setup(tag);
    const email = `${tag}-peer@example.com`;
    const peerId = (await createUser(db, { email })).user.id;
    await inviteToOrg(db, { orgId: t.orgId, email, role: "viewer", drives: [] });
    return { ...t, email, peerId };
  }

  async function promote(t: Awaited<ReturnType<typeof promoted>>) {
    await db.update(schema.orgMembers)
      .set({ role: "admin" })
      .where(eq(schema.orgMembers.userId, t.peerId))
      .run();
    await setDriveMember(db, { driveId: t.workId, userId: t.peerId, role: "admin" });
  }

  test("inviteToOrg keeps an org and drive admin added after the member list was read", async () => {
    const t = await promoted("grant-invite");
    await promote(t);
    const result = await inviteToOrg(db, {
      orgId: t.orgId,
      email: t.email,
      role: "viewer",
      drives: [
        { driveId: t.workId, role: "viewer" },
        { driveId: t.ledgerId, role: "editor" },
      ],
      invitedBy: t.adminId,
    });
    expect(await getUserOrgRole(db, t.peerId, t.orgId)).toBe("admin");
    expect(await getUserDriveRole(db, t.peerId, t.workId)).toBe("admin");
    expect(await getUserDriveRole(db, t.peerId, t.ledgerId)).toBe("editor");
    if (result.status !== "added") throw new Error("expected added");
    expect(result.orgRole).toBe("admin");
    expect(result.drives).toEqual([
      { driveId: t.workId, role: "admin" },
      { driveId: t.ledgerId, role: "editor" },
    ]);
  });

  test("inviteToOrg cannot demote the last org admin", async () => {
    const t = await setup("grant-last-admin");
    const email = "grant-last-admin-admin@example.com";
    await inviteToOrg(db, { orgId: t.orgId, email, role: "viewer", drives: [{ driveId: t.workId, role: "viewer" }] });
    expect(await getUserOrgRole(db, t.adminId, t.orgId)).toBe("admin");
    expect(await getUserDriveRole(db, t.adminId, t.workId)).toBe("admin");
  });

  test("addDriveMember keeps a drive admin added after the member list was read", async () => {
    const t = await promoted("grant-add");
    await promote(t);
    const result = await addDriveMember(db, { orgId: t.orgId, driveId: t.workId, email: t.email, role: "viewer" });
    expect(result).toMatchObject({ role: "admin", created: false });
    expect(await getUserDriveRole(db, t.peerId, t.workId)).toBe("admin");
  });

  test("a grant above the held role still raises it, and a new member gets exactly the asked role", async () => {
    const t = await promoted("grant-raise");
    expect(await addDriveMember(db, { orgId: t.orgId, driveId: t.workId, userId: t.peerId, role: "viewer" })).toMatchObject({
      role: "viewer",
      created: true,
    });
    expect(await addDriveMember(db, { orgId: t.orgId, driveId: t.workId, userId: t.peerId, role: "editor" })).toMatchObject({
      role: "editor",
      created: false,
    });
    expect((await addDriveMember(db, { orgId: t.orgId, driveId: t.workId, userId: t.peerId, role: "admin" })).role).toBe("admin");
  });

  test("acceptInvite keeps a role granted between the invite and its acceptance", async () => {
    const t = await setup("grant-accept");
    const email = "grant-accept-new@example.com";
    const pending = await invitePending(t, email, [{ driveId: t.workId, role: "viewer" }]);
    const peerId = (await createUser(db, { email })).user.id;
    // An admin adds the now-registered person directly and promotes them.
    await db.insert(schema.orgMembers).values({ orgId: t.orgId, userId: peerId, role: "admin" }).run();
    await setDriveMember(db, { driveId: t.workId, userId: peerId, role: "admin" });

    const accepted = await acceptInvite(db, { token: pending.token, userId: peerId });
    expect(accepted.role).toBe("admin");
    expect(accepted.drives).toEqual([{ driveId: t.workId, role: "admin" }]);
    expect(await getUserOrgRole(db, peerId, t.orgId)).toBe("admin");
    expect(await getUserDriveRole(db, peerId, t.workId)).toBe("admin");
  });
});

describe("parseInviteToken", () => {
  const token = "abcDEF012_-".padEnd(43, "x");

  test("accepts a bare token or an accept link", () => {
    expect(parseInviteToken(token)).toBe(token);
    expect(parseInviteToken(` https://live.example.com/invite/${token} `)).toBe(token);
    expect(parseInviteToken(`https://live.example.com/invite/${token}?ref=mail`)).toBe(token);
  });

  test("accepts the fragment form, with or without the apiUrl query", () => {
    expect(parseInviteToken(`https://live.example.com/invite#${token}`)).toBe(token);
    expect(parseInviteToken(` https://live.example.com/invite/#${token} `)).toBe(token);
    expect(
      parseInviteToken(`https://live.example.com/invite?apiUrl=https%3A%2F%2Fapi.example.com#${token}`)
    ).toBe(token);
  });

  test("rejects anything else", () => {
    expect(parseInviteToken("short")).toBeNull();
    expect(parseInviteToken(`https://live.example.com/share/${token}`)).toBeNull();
    expect(parseInviteToken(`https://live.example.com/share#${token}`)).toBeNull();
    expect(parseInviteToken("https://live.example.com/invite#short")).toBeNull();
    expect(parseInviteToken(`https://live.example.com/invite x#${token}`)).toBeNull();
    expect(parseInviteToken(`https://live.example.com/invite#a#${token}`)).toBeNull();
    expect(parseInviteToken(`https://live.example.com/invited#${token}`)).toBeNull();
  });

  test("a long pasted text that is no link costs linear time", () => {
    const text = "/invite?".repeat(25_000);
    const started = performance.now();
    expect(parseInviteToken(text)).toBeNull();
    expect(parseInviteToken(`${text} #${token}`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
    expect(parseInviteToken(`${text}#${token}`)).toBe(token);
  });
});

describe("inviteAcceptUrl", () => {
  const token = "abcDEF012_-".padEnd(43, "x");

  test("puts the token in the fragment so it never travels in an HTTP request", () => {
    const url = inviteAcceptUrl("https://live.example.com/", token)!;
    expect(url).toBe(`https://live.example.com/invite#${token}`);
    const parsed = new URL(url);
    expect(parsed.pathname + parsed.search).toBe("/invite");
    expect(parseInviteToken(url)).toBe(token);
  });

  test("is absent without an app URL", () => {
    expect(inviteAcceptUrl(undefined, token)).toBeUndefined();
  });
});
