import { describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { and, eq } from "drizzle-orm";
import { createDatabase, schema, type DB } from "../../db/index.js";
import { resolveContext } from "../context.js";
import { assertDriveInOrg, getUserDriveRole } from "../rbac.js";
import { createUser } from "../users.js";

const { driveMembers, drives } = schema;

async function setup(email = "a@example.test") {
  const db = createDatabase(":memory:");
  const { user } = await createUser(db, { email });
  const { driveId, orgId } = await resolveContext(db, { userId: user.id });
  return { db, userId: user.id, driveId, orgId };
}

const setRole = (db: DB, driveId: string, role: "viewer" | "editor" | "admin") =>
  db.update(driveMembers).set({ role }).where(eq(driveMembers.driveId, driveId)).run();

describe("per-request identity lookups", () => {
  test("build and compile their SQL once per connection", async () => {
    const { db, userId, driveId, orgId } = await setup();
    await resolveContext(db, { userId, orgId, driveId });
    await resolveContext(db, { userId, orgId });
    const compile = spyOn((db as any).$client as Database, "prepare");
    expect((await resolveContext(db, { userId, orgId, driveId })).role).toBe("admin");
    expect(await resolveContext(db, { userId, orgId })).toEqual({ orgId, driveId, role: "admin" });
    await expect(resolveContext(db, { userId: "nobody", orgId, driveId })).rejects.toThrow("Drive not found");
    await expect(resolveContext(db, { userId, orgId, driveId: "missing" })).rejects.toThrow("Drive not found");
    expect(compile).not.toHaveBeenCalled();
    compile.mockRestore();
  });

  test("see a role change, a removed member and a moved drive at once", async () => {
    const { db, userId, driveId, orgId } = await setup();
    expect(await getUserDriveRole(db, userId, driveId)).toBe("admin");
    await setRole(db, driveId, "viewer");
    expect((await resolveContext(db, { userId, orgId, driveId })).role).toBe("viewer");

    await db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, userId))).run();
    expect(await getUserDriveRole(db, userId, driveId)).toBeNull();
    await expect(resolveContext(db, { userId, orgId, driveId })).rejects.toThrow("Drive not found");

    const other = (await createUser(db, { email: "b@example.test" })).user.id;
    const otherOrg = (await resolveContext(db, { userId: other })).orgId;
    expect((await assertDriveInOrg(db, { driveId, orgId })).id).toBe(driveId);
    await db.update(drives).set({ orgId: otherOrg }).where(eq(drives.id, driveId)).run();
    await expect(assertDriveInOrg(db, { driveId, orgId })).rejects.toThrow("Drive not found in org");
  });

  test("never answer from another database", async () => {
    const one = await setup();
    const two = await setup();
    expect(await getUserDriveRole(one.db, one.userId, one.driveId)).toBe("admin");
    expect(await getUserDriveRole(two.db, one.userId, one.driveId)).toBeNull();
    expect(await getUserDriveRole(two.db, two.userId, two.driveId)).toBe("admin");
  });

  test("read inside a transaction what that transaction wrote", async () => {
    const { db, userId, driveId } = await setup();
    expect(await getUserDriveRole(db, userId, driveId)).toBe("admin");
    await expect(db.transaction(async (tx) => {
        await setRole(tx as unknown as DB, driveId, "viewer");
        expect(await getUserDriveRole(tx as unknown as DB, userId, driveId)).toBe("viewer");
        throw new Error("stop");
      })
    ).rejects.toThrow("stop");
    expect(await getUserDriveRole(db, userId, driveId)).toBe("admin");
  });
});
