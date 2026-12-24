import { describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { and, eq } from "drizzle-orm";
import { createDatabase, schema, type DB } from "../../db/index.js";
import { resolveContext } from "../context.js";
import { assertDriveInOrg, getUserDriveRole } from "../rbac.js";
import { createUser } from "../users.js";

const { driveMembers, drives } = schema;

function setup(email = "a@example.test") {
  const db = createDatabase(":memory:");
  const { user } = createUser(db, { email });
  const { driveId, orgId } = resolveContext(db, { userId: user.id });
  return { db, userId: user.id, driveId, orgId };
}

const setRole = (db: DB, driveId: string, role: "viewer" | "editor" | "admin") =>
  db.update(driveMembers).set({ role }).where(eq(driveMembers.driveId, driveId)).run();

describe("per-request identity lookups", () => {
  test("build and compile their SQL once per connection", () => {
    const { db, userId, driveId, orgId } = setup();
    resolveContext(db, { userId, orgId, driveId });
    resolveContext(db, { userId, orgId });
    const compile = spyOn((db as any).$client as Database, "prepare");
    expect(resolveContext(db, { userId, orgId, driveId }).role).toBe("admin");
    expect(resolveContext(db, { userId, orgId })).toEqual({ orgId, driveId, role: "admin" });
    expect(() => resolveContext(db, { userId: "nobody", orgId, driveId })).toThrow("Drive not found");
    expect(() => resolveContext(db, { userId, orgId, driveId: "missing" })).toThrow("Drive not found");
    expect(compile).not.toHaveBeenCalled();
    compile.mockRestore();
  });

  test("see a role change, a removed member and a moved drive at once", () => {
    const { db, userId, driveId, orgId } = setup();
    expect(getUserDriveRole(db, userId, driveId)).toBe("admin");
    setRole(db, driveId, "viewer");
    expect(resolveContext(db, { userId, orgId, driveId }).role).toBe("viewer");

    db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, userId))).run();
    expect(getUserDriveRole(db, userId, driveId)).toBeNull();
    expect(() => resolveContext(db, { userId, orgId, driveId })).toThrow("Drive not found");

    const other = createUser(db, { email: "b@example.test" }).user.id;
    const otherOrg = resolveContext(db, { userId: other }).orgId;
    expect(assertDriveInOrg(db, { driveId, orgId }).id).toBe(driveId);
    db.update(drives).set({ orgId: otherOrg }).where(eq(drives.id, driveId)).run();
    expect(() => assertDriveInOrg(db, { driveId, orgId })).toThrow("Drive not found in org");
  });

  test("never answer from another database", () => {
    const one = setup();
    const two = setup();
    expect(getUserDriveRole(one.db, one.userId, one.driveId)).toBe("admin");
    expect(getUserDriveRole(two.db, one.userId, one.driveId)).toBeNull();
    expect(getUserDriveRole(two.db, two.userId, two.driveId)).toBe("admin");
  });

  test("read inside a transaction what that transaction wrote", () => {
    const { db, userId, driveId } = setup();
    expect(getUserDriveRole(db, userId, driveId)).toBe("admin");
    expect(() =>
      db.transaction((tx) => {
        setRole(tx as unknown as DB, driveId, "viewer");
        expect(getUserDriveRole(tx as unknown as DB, userId, driveId)).toBe("viewer");
        throw new Error("stop");
      })
    ).toThrow("stop");
    expect(getUserDriveRole(db, userId, driveId)).toBe("admin");
  });
});
