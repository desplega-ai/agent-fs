import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "../../db/index.js";
import { createUser } from "../../identity/users.js";
import { setDriveMember } from "../../identity/drives.js";
import { PermissionDeniedError } from "../../errors.js";
import { createTestContext } from "../../test-utils.js";
import { dispatchOp } from "../index.js";
import type { DriveMembersResult } from "../types.js";

describe("drive-members", () => {
  test("a viewer sees only public members of the active drive", async () => {
    const { ctx, db, userId, driveId } = await createTestContext();
    await db.update(schema.users)
      .set({ displayName: "Zed" })
      .where(eq(schema.users.id, userId))
      .run();

    const viewer = await createUser(db, { email: "alice@example.com" });
    await setDriveMember(db, {
      driveId,
      userId: viewer.user.id,
      role: "viewer",
    });
    const outsider = await createUser(db, { email: "outsider@example.com" });

    const result = await dispatchOp(
      { ...ctx, userId: viewer.user.id },
      "drive-members",
      {}
    ) as DriveMembersResult;

    expect(result.members).toEqual([
      {
        userId: viewer.user.id,
        email: "alice@example.com",
        displayName: null,
      },
      {
        userId,
        email: "test@example.com",
        displayName: "Zed",
      },
    ]);
    expect(result.members.some((member) => member.userId === outsider.user.id)).toBe(false);
    for (const member of result.members) {
      expect(member).not.toHaveProperty("role");
    }
  });

  test("rejects users without active-drive membership", async () => {
    const { ctx, db } = await createTestContext();
    const outsider = await createUser(db, { email: "outsider@example.com" });

    await expect(
      dispatchOp({ ...ctx, userId: outsider.user.id }, "drive-members", {})).rejects.toThrow(PermissionDeniedError);
  });
});
