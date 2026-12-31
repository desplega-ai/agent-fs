import { eq, and, sql } from "drizzle-orm";
import { creationOrder, schema } from "../db/index.js";
import type { DB } from "../db/index.js";
import { NotFoundError, ValidationError } from "../errors.js";
import { createDrive, describeDrives, findSoleAdminDrives, revokeSharesCreatedBy } from "./drives.js";
import { assertName } from "./field-lengths.js";
import { grantDriveRole, grantOrgRole } from "./grants.js";
import { assertDriveInOrg, getUserDriveRole, getUserOrgRole } from "./rbac.js";
import { createPendingInvite, revokeInvitesCreatedBy, revokeOpenInviteForEmail } from "./invites.js";
import { ambiguousEmailError, resolveUserByEmail } from "./users.js";
import { revokeGrantedKeys } from "./api-keys.js";
import type { EmailUser } from "./users.js";
import type { PendingInviteResult } from "./invites.js";

export async function createOrg(
  db: DB,
  params: { name: string; userId: string; isPersonal?: boolean }
): Promise<{ id: string; name: string }> {
  assertName(params.name);
  return db.transaction(async (db) => {
    const id = crypto.randomUUID();
    const now = new Date();

    await db.insert(schema.orgs)
      .values({
        id,
        name: params.name,
        isPersonal: params.isPersonal ?? false,
        ownerUserId: params.isPersonal ? params.userId : null,
        createdAt: now,
      })
      .run();

    // Add creator as admin
    await db.insert(schema.orgMembers)
      .values({ orgId: id, userId: params.userId, role: "admin" })
      .run();

    // Create default drive with explicit creator admin membership
    await createDrive(db, {
      orgId: id,
      name: "default",
      isDefault: true,
      creatorUserId: params.userId,
    });

    return { id, name: params.name };
  });
}

/**
 * The personal org created for this user at registration. Other people can be
 * members of it, and the user can be a member of other people's personal orgs,
 * so this reads the owner, never membership.
 */
export async function getPersonalOrgId(db: DB, userId: string): Promise<string | null> {
  const org = await db
    .select({ id: schema.orgs.id })
    .from(schema.orgs)
    .where(and(eq(schema.orgs.ownerUserId, userId), eq(schema.orgs.isPersonal, true)))
    .get();
  return org?.id ?? null;
}

export async function listUserOrgs(
  db: DB,
  userId: string
): Promise<Array<{ id: string; name: string; role: string; isPersonal: boolean }>> {
  const memberships = await db
    .select({
      orgId: schema.orgMembers.orgId,
      role: schema.orgMembers.role,
      name: schema.orgs.name,
      isPersonal: schema.orgs.isPersonal,
    })
    .from(schema.orgMembers)
    .innerJoin(schema.orgs, eq(schema.orgMembers.orgId, schema.orgs.id))
    .where(eq(schema.orgMembers.userId, userId))
    .orderBy(creationOrder(schema.orgMembers))
    .all();

  return memberships.map((m) => ({
    id: m.orgId,
    name: m.name,
    role: m.role,
    isPersonal: m.isPersonal,
  }));
}

export interface OrgInfo {
  id: string;
  name: string;
  isPersonal: boolean;
  /** The agent-swarm dashboard the live UI offers for sign-in; null when unset. */
  swarmUrl: string | null;
}

export async function getOrg(db: DB, orgId: string): Promise<OrgInfo | null> {
  const org = await db
    .select()
    .from(schema.orgs)
    .where(eq(schema.orgs.id, orgId))
    .get();

  if (!org) return null;
  return { id: org.id, name: org.name, isPersonal: org.isPersonal, swarmUrl: org.swarmUrl ?? null };
}

const MAX_SWARM_URL_LENGTH = 2048;

/**
 * Validate a swarm URL for `PATCH /orgs/{orgId}`: an absolute http(s) URL
 * without credentials, query or fragment, or null to clear it. A trailing
 * slash is dropped so clients can append `/fs/continue`.
 */
export function parseSwarmUrl(value: unknown): string | null {
  if (value === null) return null;
  const invalid = () =>
    new ValidationError("swarmUrl must be an absolute http or https URL, or null", {
      field: "swarmUrl",
      suggestion: "Send the dashboard origin, e.g. https://swarm.example.com",
    });
  if (typeof value !== "string" || value.length > MAX_SWARM_URL_LENGTH) throw invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalid();
  if (url.username || url.password || url.search || url.hash) throw invalid();
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** Set or clear the org's swarm URL. Setting the stored value again is a no-op. */
export async function setOrgSwarmUrl(db: DB, params: { orgId: string; swarmUrl: string | null }): Promise<OrgInfo> {
  await db.update(schema.orgs)
    .set({ swarmUrl: params.swarmUrl })
    .where(eq(schema.orgs.id, params.orgId))
    .run();
  const org = await getOrg(db, params.orgId);
  if (!org) throw new NotFoundError(`Org not found: ${params.orgId}`);
  return org;
}

export async function listOrgMembers(
  db: DB,
  orgId: string
): Promise<Array<{ userId: string; email: string; role: string }>> {
  return db
    .select({
      userId: schema.orgMembers.userId,
      email: schema.users.email,
      role: schema.orgMembers.role,
    })
    .from(schema.orgMembers)
    .innerJoin(schema.users, eq(schema.orgMembers.userId, schema.users.id))
    .where(eq(schema.orgMembers.orgId, orgId))
    .orderBy(schema.orgMembers.userId)
    .all();
}

export async function updateOrgMemberRole(
  db: DB,
  params: { orgId: string; userId: string; role: "viewer" | "editor" | "admin" }
): Promise<void> {
  return db.transaction(async (db) => {
    const existing = await db
      .select({ role: schema.orgMembers.role })
      .from(schema.orgMembers)
      .where(
        and(
          eq(schema.orgMembers.orgId, params.orgId),
          eq(schema.orgMembers.userId, params.userId)
        )
      )
      .get();

    if (!existing) {
      throw new Error("Member not found in org");
    }

    // Guard: if downgrading from admin, ensure at least one admin remains
    if (existing.role === "admin" && params.role !== "admin") {
      const adminCount = (await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.orgMembers)
        .where(
          and(
            eq(schema.orgMembers.orgId, params.orgId),
            eq(schema.orgMembers.role, "admin")
          )
        )
        .get())!.count;

      if (adminCount <= 1) {
        throw new Error("Cannot remove the last admin from the org");
      }
    }

    await db.update(schema.orgMembers)
      .set({ role: params.role })
      .where(
        and(
          eq(schema.orgMembers.orgId, params.orgId),
          eq(schema.orgMembers.userId, params.userId)
        )
      )
      .run();
    // Keys this user minted for others here, and invites they sent, were
    // granted on their admin role.
    if (existing.role === "admin" && params.role !== "admin") {
      await revokeGrantedKeys(db, { reason: "adminDemoted", orgId: params.orgId, userId: params.userId });
      await revokeInvitesCreatedBy(db, { orgId: params.orgId, userId: params.userId });
    }
  });
}

export async function removeOrgMember(
  db: DB,
  params: { orgId: string; userId: string }
): Promise<void> {
  return db.transaction(async (tx) => {
    // Guard: cannot remove from personal org
    const org = await tx
      .select({ isPersonal: schema.orgs.isPersonal })
      .from(schema.orgs)
      .where(eq(schema.orgs.id, params.orgId))
      .get();

    if (org?.isPersonal) {
      throw new Error("Cannot remove members from a personal org");
    }

    // Guard: cannot remove last admin
    const member = await tx
      .select({ role: schema.orgMembers.role })
      .from(schema.orgMembers)
      .where(
        and(
          eq(schema.orgMembers.orgId, params.orgId),
          eq(schema.orgMembers.userId, params.userId)
        )
      )
      .get();

    if (!member) {
      throw new Error("Member not found in org");
    }

    if (member.role === "admin") {
      const adminCount = (await tx
        .select({ count: sql<number>`count(*)` })
        .from(schema.orgMembers)
        .where(
          and(
            eq(schema.orgMembers.orgId, params.orgId),
            eq(schema.orgMembers.role, "admin")
          )
        )
        .get())!.count;

      if (adminCount <= 1) {
        throw new Error("Cannot remove the last admin from the org");
      }
    }

    // Remove from all drives in this org
    const orgDrives = await tx
      .select({ id: schema.drives.id })
      .from(schema.drives)
      .where(eq(schema.drives.orgId, params.orgId))
      .all();

    // Guard: the cascade must not strip a drive of its only admin. Check every
    // drive before the first delete so a refusal leaves no partial removal, and
    // name every drive that blocks it so one retry is enough.
    const blocking = await findSoleAdminDrives(tx, {
      userId: params.userId,
      driveIds: orgDrives.map((d) => d.id),
    });
    if (blocking.length > 0) {
      throw new ValidationError(
        `Cannot remove this member: they are the only admin of ${blocking.length === 1 ? "drive" : "drives"} ${describeDrives(blocking)}`,
        { suggestion: "Make another member an admin of each of these drives first" }
      );
    }

    for (const drive of orgDrives) {
      await tx.delete(schema.driveMembers)
        .where(
          and(
            eq(schema.driveMembers.driveId, drive.id),
            eq(schema.driveMembers.userId, params.userId)
          )
        )
        .run();
    }

    // Remove from org
    await tx.delete(schema.orgMembers)
      .where(
        and(
          eq(schema.orgMembers.orgId, params.orgId),
          eq(schema.orgMembers.userId, params.userId)
        )
      )
      .run();

    // Org-scoped keys die with the membership: the member's own keys for this
    // org, and any key they minted here for someone else as an admin.
    await revokeGrantedKeys(tx, { reason: "memberLeftOrg", orgId: params.orgId, userId: params.userId });
    await revokeSharesCreatedBy(tx, { orgId: params.orgId, userId: params.userId });
    await revokeInvitesCreatedBy(tx, { orgId: params.orgId, userId: params.userId });
  });
}

export type MemberRole = "viewer" | "editor" | "admin";

export interface DriveGrant {
  driveId: string;
  role: MemberRole;
}

export interface AddedInviteResult {
  status: "added";
  userId: string;
  email: string;
  /** The org role they hold afterwards: grants only raise, so this can exceed the requested one. */
  orgRole: MemberRole;
  drives: DriveGrant[];
}

export type InviteResult = AddedInviteResult | PendingInviteResult;

/**
 * Invite someone to an org and grant them drive access.
 *
 * `drives` omitted keeps the original behaviour: the default drive with the
 * org role. `drives: []` adds org membership only. Every drive id must belong
 * to `orgId`; validation runs before any write.
 *
 * With `invitedBy` (every admin-facing route), anyone not yet in the org gets
 * a pending invite (replacing any earlier one) whose accept token is returned
 * once, whether or not the email has an account: joining an org is the
 * invitee's choice, so nobody is added before they accept. Someone already in
 * the org has the grants applied at once, raise-only, and any pending invite
 * for that email is revoked.
 *
 * Without `invitedBy` (trusted in-process callers such as seeding and tests)
 * an existing account is added at once and an unknown email is a NotFoundError.
 */
export async function inviteToOrg(
  db: DB,
  params: {
    orgId: string;
    email: string;
    role: MemberRole;
    drives?: DriveGrant[];
    /** User id of the admin sending the invite. Enables pending invites. */
    invitedBy?: string;
  }
): Promise<InviteResult> {
  return db.transaction(async (db) => {
    const lookup = await resolveUserByEmail(db, params.email);
    if (lookup.kind === "ambiguous") {
      throw ambiguousEmailError(params.email, lookup.candidates.length);
    }
    const user = lookup.kind === "found" ? lookup.user : null;
    if (!user && !params.invitedBy) {
      throw new NotFoundError(`User with email ${params.email.trim()} not found`, {
        suggestion: "The person must register an agent-fs account first",
      });
    }

    const grants = await resolveInviteGrants(db, params.orgId, params.role, params.drives);

    const isMember = user !== null && await getUserOrgRole(db, user.id, params.orgId) !== null;
    if (!user || (params.invitedBy && !isMember)) {
      return createPendingInvite(db, {
        orgId: params.orgId,
        email: params.email,
        role: params.role,
        drives: grants,
        invitedBy: params.invitedBy!,
      });
    }

    // Grants only raise: an existing member's org and drive roles never drop
    // below what they have, whatever a stale client read told the admin. The
    // result reports the roles they hold afterwards.
    const orgRole = await grantOrgRole(db, { orgId: params.orgId, userId: user.id, role: params.role });
    const held: DriveGrant[] = [];
    for (const { driveId, role } of grants) {
      held.push({ driveId, role: (await grantDriveRole(db, { driveId, userId: user.id, role })).role });
    }

    // The person registered after an earlier pending invite: this direct add
    // supersedes it, so the old link stops working.
    await revokeOpenInviteForEmail(db, params.orgId, user.email);

    return { status: "added", userId: user.id, email: user.email, orgRole, drives: held };
  });
}

/** Validate and dedupe drive grants, or pick the default drive when omitted. */
async function resolveInviteGrants(
  db: DB,
  orgId: string,
  role: MemberRole,
  drives: DriveGrant[] | undefined
): Promise<DriveGrant[]> {
  if (drives === undefined) {
    const defaultDrive = await db
      .select({ id: schema.drives.id })
      .from(schema.drives)
      .where(and(eq(schema.drives.orgId, orgId), eq(schema.drives.isDefault, true)))
      .get();
    return defaultDrive ? [{ driveId: defaultDrive.id, role }] : [];
  }
  // Last grant wins when a drive is listed twice.
  const grants = [...new Map(drives.map((g) => [g.driveId, g] as const)).values()];
  for (const grant of grants) {
    await assertDriveInOrg(db, { driveId: grant.driveId, orgId });
  }
  return grants;
}

/**
 * Grant an existing org member access to one drive. A role they already hold
 * on the drive is never lowered (the result carries the role they end up with);
 * lowering one is `updateDriveMemberRole`, which guards the last admin. Unknown emails
 * and accounts outside the org get the same 404, so drive admins cannot use
 * this to probe which accounts exist.
 */
export async function addDriveMember(
  db: DB,
  params: {
    orgId: string;
    driveId: string;
    role: MemberRole;
  } & ({ email: string; userId?: undefined } | { userId: string; email?: undefined })
): Promise<{ userId: string; email: string; driveId: string; role: MemberRole; created: boolean }> {
  return db.transaction(async (db) => {
    await assertDriveInOrg(db, { driveId: params.driveId, orgId: params.orgId });

    let user: EmailUser | null;
    if (params.userId !== undefined) {
      user =
        await db
          .select({ id: schema.users.id, email: schema.users.email })
          .from(schema.users)
          .where(eq(schema.users.id, params.userId))
          .get() ?? null;
    } else {
      const lookup = await resolveUserByEmail(db, params.email);
      if (lookup.kind === "ambiguous") {
        // Report ambiguity only among org members; any account outside the
        // org stays behind the uniform 404 below.
        let members = 0;
        for (const { id } of lookup.candidates) {
          if (await getUserOrgRole(db, id, params.orgId)) members++;
        }
        if (members > 1) throw ambiguousEmailError(params.email, members);
      }
      user = lookup.kind === "found" ? lookup.user : null;
    }

    const orgRole = user ? await getUserOrgRole(db, user.id, params.orgId) : null;
    if (!user || !orgRole) {
      throw new NotFoundError("Not a member of this org", {
        suggestion: "Ask an org admin to invite them to the org first, and use the account's exact email",
      });
    }

    const userId = user.id;
    const { role, created } = await grantDriveRole(db, { driveId: params.driveId, userId, role: params.role });
    return { userId, email: user.email, driveId: params.driveId, role, created };
  });
}
