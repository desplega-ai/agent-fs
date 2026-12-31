import { eq, and, isNull, sql } from "drizzle-orm";
import { creationOrder, schema } from "../db/index.js";
import type { DB } from "../db/index.js";
import { ValidationError } from "../errors.js";
import { assertName } from "./field-lengths.js";
import { getUserOrgRole } from "./rbac.js";
import type { Role } from "./rbac.js";

export async function createDrive(
  db: DB,
  params: {
    orgId: string;
    name: string;
    isDefault?: boolean;
    /**
     * When provided, the creator gets an explicit 'admin' drive membership
     * row. Under strict membership (drives are only visible to explicit
     * members) every user-facing creation path should pass this.
     */
    creatorUserId?: string;
  }
): Promise<{ id: string; name: string }> {
  assertName(params.name);
  return db.transaction(async (db) => {
    const id = crypto.randomUUID();
    const now = new Date();

    await db.insert(schema.drives)
      .values({
        id,
        orgId: params.orgId,
        name: params.name,
        isDefault: params.isDefault ?? false,
        createdAt: now,
      })
      .run();

    if (params.creatorUserId) {
      await db.insert(schema.driveMembers)
        .values({ driveId: id, userId: params.creatorUserId, role: "admin" })
        .run();
    }

    return { id, name: params.name };
  });
}

export async function listDrives(
  db: DB,
  orgId: string
): Promise<Array<{ id: string; name: string; isDefault: boolean }>> {
  return (await db
    .select()
    .from(schema.drives)
    .where(eq(schema.drives.orgId, orgId))
    .orderBy(creationOrder(schema.drives))
    .all())
    .map((d) => ({ id: d.id, name: d.name, isDefault: d.isDefault }));
}

/**
 * List drives in an org that the user can see.
 *
 * Strict explicit membership: a drive is visible to the user iff the user
 * has a row in `drive_members` for that drive. Drives with zero member
 * rows are visible to NO ONE (the old "public drive" fallback is gone —
 * creation paths add an explicit creator membership, and `runMigrations()`
 * backfills org admins onto pre-existing zero-member drives).
 *
 * The FUSE mount uses this to populate its root readdir without seeing
 * drives it can't access.
 */
export async function listDrivesForUser(
  db: DB,
  orgId: string,
  userId: string,
  options: { includeFileSummary?: boolean } = {}
): Promise<Array<{ id: string; name: string; isDefault: boolean; fileCountLowerBound?: number }>> {
  return db
    .select({
      id: schema.drives.id,
      name: schema.drives.name,
      isDefault: schema.drives.isDefault,
      // Only the HTTP drive list needs this summary. Other callers avoid file queries.
      ...(options.includeFileSummary ? {
        // The partial live-file index skips tombstones and folder markers before LIMIT.
        fileCountLowerBound: sql<number>`(
          select count(*) from (
            select 1 from ${schema.files}
            where ${schema.files.driveId} = ${schema.drives.id}
              and ${schema.files.isDeleted} = 0
              and ${schema.files.path} not like '%/'
            limit 5
          )
        )`,
      } : {}),
    })
    .from(schema.drives)
    .innerJoin(
      schema.driveMembers,
      eq(schema.driveMembers.driveId, schema.drives.id)
    )
    .where(
      and(
        eq(schema.drives.orgId, orgId),
        eq(schema.driveMembers.userId, userId)
      )
    )
    // The CLI falls back to the first drive when the user is not on the default
    // one, so the order must not depend on the index SQLite picks.
    .orderBy(schema.driveMembers.driveId)
    .all();
}

/**
 * Drives whose membership `userId` may manage: every drive in the org for an
 * org admin, otherwise the drives where the user is drive admin. `myRole` is
 * the caller's own drive role (null when an org admin is not on the drive).
 */
export async function listManageableDrives(
  db: DB,
  orgId: string,
  userId: string
): Promise<Array<{ id: string; name: string; isDefault: boolean; myRole: Role | null }>> {
  const orgAdmin = await getUserOrgRole(db, userId, orgId) === "admin";
  const drives = await db
    .select({
      id: schema.drives.id,
      name: schema.drives.name,
      isDefault: schema.drives.isDefault,
      myRole: schema.driveMembers.role,
    })
    .from(schema.drives)
    .leftJoin(
      schema.driveMembers,
      and(
        eq(schema.driveMembers.driveId, schema.drives.id),
        eq(schema.driveMembers.userId, userId)
      )
    )
    .where(eq(schema.drives.orgId, orgId))
    .orderBy(creationOrder(schema.drives))
    .all();
  return drives
    .filter((d) => orgAdmin || d.myRole === "admin");
}

export async function getDrive(
  db: DB,
  driveId: string
): Promise<{ id: string; name: string; orgId: string; isDefault: boolean } | null> {
  const drive = await db
    .select()
    .from(schema.drives)
    .where(eq(schema.drives.id, driveId))
    .get();

  if (!drive) return null;
  return { id: drive.id, name: drive.name, orgId: drive.orgId, isDefault: drive.isDefault };
}

export async function listDriveMembers(
  db: DB,
  driveId: string
): Promise<Array<{ userId: string; email: string; role: string }>> {
  return db
    .select({
      userId: schema.driveMembers.userId,
      email: schema.users.email,
      role: schema.driveMembers.role,
    })
    .from(schema.driveMembers)
    .innerJoin(schema.users, eq(schema.driveMembers.userId, schema.users.id))
    .where(eq(schema.driveMembers.driveId, driveId))
    .orderBy(schema.driveMembers.userId)
    .all();
}

export async function listDriveMembersPublic(
  db: DB,
  driveId: string
): Promise<Array<{ userId: string; email: string; displayName: string | null }>> {
  return db
    .select({
      userId: schema.users.id,
      email: schema.users.email,
      displayName: schema.users.displayName,
    })
    .from(schema.driveMembers)
    .innerJoin(schema.users, eq(schema.driveMembers.userId, schema.users.id))
    .where(eq(schema.driveMembers.driveId, driveId))
    .orderBy(schema.driveMembers.userId)
    .all();
}

/**
 * Of `driveIds`, the drives where `userId` is the only admin. A drive keeps at
 * least one explicit admin, so these are the drives the member cannot leave.
 */
export async function findSoleAdminDrives(
  db: DB,
  params: { userId: string; driveIds: string[] }
): Promise<Array<{ id: string; name: string }>> {
  const blocking: Array<{ id: string; name: string }> = [];
  for (const driveId of params.driveIds) {
    const admins = await db
      .select({ userId: schema.driveMembers.userId })
      .from(schema.driveMembers)
      .where(
        and(
          eq(schema.driveMembers.driveId, driveId),
          eq(schema.driveMembers.role, "admin")
        )
      )
      .all();
    if (admins.length === 1 && admins[0].userId === params.userId) {
      const drive = await db
        .select({ name: schema.drives.name })
        .from(schema.drives)
        .where(eq(schema.drives.id, driveId))
        .get();
      blocking.push({ id: driveId, name: drive?.name ?? driveId });
    }
  }
  return blocking;
}

/** "work" (drv_1), "docs" (drv_2): names are not unique across orgs, so the id rides along. */
export function describeDrives(drives: Array<{ id: string; name: string }>): string {
  return drives.map((d) => `"${d.name}" (${d.id})`).join(", ");
}

/**
 * Throw when `userId` is the only admin of the drive. A drive keeps at least
 * one explicit admin: demoting or removing the last one is refused so the drive
 * is never left without someone who can manage it.
 */
export async function assertNotLastDriveAdmin(
  db: DB,
  params: { driveId: string; userId: string; action: "demote" | "remove" }
): Promise<void> {
  const blocking = await findSoleAdminDrives(db, { userId: params.userId, driveIds: [params.driveId] });
  if (blocking.length > 0) {
    throw new ValidationError(
      `Cannot ${params.action} the only admin of drive ${describeDrives(blocking)}`,
      { suggestion: "Make another member an admin of the drive first" }
    );
  }
}

export async function updateDriveMemberRole(
  db: DB,
  params: { driveId: string; userId: string; role: "viewer" | "editor" | "admin" }
): Promise<void> {
  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ role: schema.driveMembers.role })
      .from(schema.driveMembers)
      .where(
        and(
          eq(schema.driveMembers.driveId, params.driveId),
          eq(schema.driveMembers.userId, params.userId)
        )
      )
      .get();

    if (!existing) {
      throw new Error("Member not found in drive");
    }

    if (existing.role === "admin" && params.role !== "admin") {
      await assertNotLastDriveAdmin(tx, { ...params, action: "demote" });
    }

    await tx.update(schema.driveMembers)
      .set({ role: params.role })
      .where(
        and(
          eq(schema.driveMembers.driveId, params.driveId),
          eq(schema.driveMembers.userId, params.userId)
        )
      )
      .run();
  });
}

export async function removeDriveMember(
  db: DB,
  params: { driveId: string; userId: string }
): Promise<void> {
  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ role: schema.driveMembers.role })
      .from(schema.driveMembers)
      .where(
        and(
          eq(schema.driveMembers.driveId, params.driveId),
          eq(schema.driveMembers.userId, params.userId)
        )
      )
      .get();

    if (!existing) {
      throw new Error("Member not found in drive");
    }

    if (existing.role === "admin") {
      await assertNotLastDriveAdmin(tx, { ...params, action: "remove" });
    }

    await tx.delete(schema.driveMembers)
      .where(
        and(
          eq(schema.driveMembers.driveId, params.driveId),
          eq(schema.driveMembers.userId, params.userId)
        )
      )
      .run();

    await revokeSharesCreatedBy(tx, { driveId: params.driveId, userId: params.userId });
  });
}

/**
 * Share links are minted on a drive membership, so they end with it, the way
 * org-scoped API keys do (revokeGrantedKeys). Scoped to one drive or a whole org.
 */
export async function revokeSharesCreatedBy(
  tx: DB,
  params: { userId: string } & ({ driveId: string } | { orgId: string })
): Promise<void> {
  const s = schema.shares;
  const scope = "driveId" in params ? eq(s.driveId, params.driveId) : eq(s.orgId, params.orgId);
  await tx.update(s)
    .set({ revokedAt: new Date() })
    .where(and(scope, eq(s.createdBy, params.userId), isNull(s.revokedAt)))
    .run();
}

export async function setDriveMember(
  db: DB,
  params: { driveId: string; userId: string; role: "viewer" | "editor" | "admin" }
): Promise<void> {
  await db.insert(schema.driveMembers)
    .values({
      driveId: params.driveId,
      userId: params.userId,
      role: params.role,
    })
    .onConflictDoUpdate({
      target: [schema.driveMembers.driveId, schema.driveMembers.userId],
      set: { role: params.role },
    })
    .run();
}
