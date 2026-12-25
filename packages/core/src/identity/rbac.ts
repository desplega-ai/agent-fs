import { eq, and, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DB } from "../db/index.js";
import { NotFoundError, PermissionDeniedError } from "../errors.js";

export type Role = "viewer" | "editor" | "admin";

const ROLE_LEVELS: Record<Role, number> = {
  viewer: 0,
  editor: 1,
  admin: 2,
};

// Op-to-minimum-role mapping
const OP_ROLES: Record<string, Role> = {
  ls: "viewer",
  cat: "viewer",
  tail: "viewer",
  stat: "viewer",
  reveal: "viewer",
  grep: "viewer",
  fts: "viewer",
  search: "viewer",
  "vec-search": "viewer",
  log: "viewer",
  diff: "viewer",
  recent: "viewer",
  tree: "viewer",
  glob: "viewer",
  find: "viewer",
  sql: "viewer",
  "signed-url": "viewer",
  "share-create": "viewer",
  "share-revoke": "viewer",
  "share-list": "viewer",
  write: "editor",
  edit: "editor",
  append: "editor",
  rm: "editor",
  mv: "editor",
  cp: "editor",
  revert: "editor",
  "upload-start": "editor",
  "upload-part-url": "editor",
  "upload-finish": "editor",
  "upload-abort": "editor",
  reindex: "admin",
  "comment-add": "editor",
  "comment-list": "viewer",
  "comment-get": "viewer",
  "comment-notification-list": "viewer",
  "comment-notification-read": "viewer",
  "drive-members": "viewer",
  "favorite-add": "viewer",
  "favorite-remove": "viewer",
  "favorite-list": "viewer",
  "comment-update": "editor",
  "comment-delete": "editor",
  "comment-resolve": "editor",
  // Webhook ops: "viewer" is only the membership floor. Each handler enforces
  // drive admin (drive hooks) or org admin (org hooks) via
  // authorizeWebhookScope in webhooks/subscriptions.ts.
  "webhook-create": "viewer",
  "webhook-list": "viewer",
  "webhook-update": "viewer",
  "webhook-delete": "viewer",
  "webhook-test": "viewer",
  "webhook-deliveries": "viewer",
  "webhook-redeliver": "viewer",
};

export function getRequiredRole(opName: string): Role {
  return Object.hasOwn(OP_ROLES, opName) ? OP_ROLES[opName] : "admin";
}

/** True when `role` is present and at least as privileged as `required`. */
export function roleAtLeast(
  role: Role | null | undefined,
  required: Role
): boolean {
  if (!role) return false;
  return ROLE_LEVELS[role] >= ROLE_LEVELS[required];
}

/**
 * Build a query once per connection. These lookups run on every request, and
 * drizzle spends several times longer building the SQL than SQLite needs to
 * answer it.
 */
export function perConnection<Q>(build: (db: DB) => Q): (db: DB) => Q {
  const built = new WeakMap<DB, Q>();
  return (db) => {
    let query = built.get(db);
    if (!query) built.set(db, (query = build(db)));
    return query;
  };
}

export const driveById = perConnection((db) =>
  db
    .select()
    .from(schema.drives)
    .where(eq(schema.drives.id, sql.placeholder("driveId")))
    .prepare()
);

const driveMembership = perConnection((db) =>
  db
    .select()
    .from(schema.driveMembers)
    .where(
      and(
        eq(schema.driveMembers.driveId, sql.placeholder("driveId")),
        eq(schema.driveMembers.userId, sql.placeholder("userId"))
      )
    )
    .prepare()
);

export async function getUserOrgRole(
  db: DB,
  userId: string,
  orgId: string
): Promise<Role | null> {
  const member = await db
    .select()
    .from(schema.orgMembers)
    .where(
      and(
        eq(schema.orgMembers.orgId, orgId),
        eq(schema.orgMembers.userId, userId)
      )
    )
    .get();

  return (member?.role as Role) ?? null;
}

export async function getUserDriveRole(
  db: DB,
  userId: string,
  driveId: string
): Promise<Role | null> {
  const member = await driveMembership(db).get({ driveId, userId });
  return (member?.role as Role) ?? null;
}

/**
 * Require an explicit drive membership with at least `requiredRole`.
 * Returns the user's actual drive role on success.
 */
export async function requireDriveRole(
  db: DB,
  params: { userId: string; driveId: string; requiredRole: Role }
): Promise<Role> {
  const userRole = await getUserDriveRole(db, params.userId, params.driveId);

  if (!userRole) {
    throw new PermissionDeniedError("You do not have access to this drive", {
      requiredRole: params.requiredRole,
      yourRole: "none",
      suggestion: "Request access from the drive admin",
    });
  }

  if (ROLE_LEVELS[userRole] < ROLE_LEVELS[params.requiredRole]) {
    throw new PermissionDeniedError(
      `This operation requires '${params.requiredRole}' role, but you have '${userRole}'`,
      {
        requiredRole: params.requiredRole,
        yourRole: userRole,
        suggestion:
          params.requiredRole === "editor"
            ? "Ask a drive admin to upgrade your role to editor"
            : "Ask a drive admin to upgrade your role",
      }
    );
  }

  return userRole;
}

export async function checkPermission(
  db: DB,
  params: { userId: string; driveId: string; requiredRole: Role }
): Promise<void> {
  await requireDriveRole(db, params);
}

/**
 * Require an explicit org membership with at least `requiredRole`.
 * Returns the user's actual org role on success.
 */
export async function requireOrgRole(
  db: DB,
  params: { userId: string; orgId: string; requiredRole: Role }
): Promise<Role> {
  const userRole = await getUserOrgRole(db, params.userId, params.orgId);

  if (!userRole) {
    throw new PermissionDeniedError(
      "You do not have access to this organization",
      {
        requiredRole: params.requiredRole,
        yourRole: "none",
        suggestion: "Request access from an org admin",
      }
    );
  }

  if (ROLE_LEVELS[userRole] < ROLE_LEVELS[params.requiredRole]) {
    throw new PermissionDeniedError(
      `This operation requires '${params.requiredRole}' role in the org, but you have '${userRole}'`,
      {
        requiredRole: params.requiredRole,
        yourRole: userRole,
        suggestion: "Ask an org admin to upgrade your role",
      }
    );
  }

  return userRole;
}

/**
 * Require drive administration rights: an explicit drive 'admin' membership,
 * or 'admin' membership in the drive's owning org.
 * Returns the role that satisfied the check.
 */
export async function requireDriveAdmin(
  db: DB,
  params: { userId: string; driveId: string }
): Promise<Role> {
  const drive = await driveById(db).get({ driveId: params.driveId });

  if (!drive) {
    throw new NotFoundError(`Drive not found: ${params.driveId}`);
  }

  const driveRole = await getUserDriveRole(db, params.userId, params.driveId);
  if (driveRole === "admin") return driveRole;

  const orgRole = await getUserOrgRole(db, params.userId, drive.orgId);
  if (orgRole === "admin") return orgRole;

  throw new PermissionDeniedError(
    "This operation requires drive admin or org admin role",
    {
      requiredRole: "admin",
      yourRole: driveRole ?? orgRole ?? "none",
      suggestion: "Ask a drive or org admin to perform this operation",
    }
  );
}

/**
 * Assert that `driveId` exists and belongs to `orgId`.
 * Throws NotFoundError otherwise (same error for "missing" and "wrong org"
 * so cross-tenant callers cannot probe drive existence).
 * Returns the drive on success.
 */
export async function assertDriveInOrg(
  db: DB,
  params: { driveId: string; orgId: string }
): Promise<{ id: string; orgId: string; name: string; isDefault: boolean }> {
  const drive = await driveById(db).get({ driveId: params.driveId });

  if (!drive || drive.orgId !== params.orgId) {
    throw new NotFoundError(`Drive not found in org: ${params.driveId}`, {
      suggestion: "Check the driveId belongs to the org you are addressing",
    });
  }

  return {
    id: drive.id,
    orgId: drive.orgId,
    name: drive.name,
    isDefault: drive.isDefault,
  };
}
