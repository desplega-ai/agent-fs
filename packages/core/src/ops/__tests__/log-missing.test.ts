import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { NotFoundError } from "../../errors.js";
import { write } from "../write.js";
import { rm } from "../rm.js";
import { log } from "../log.js";

describe("log on a missing path", () => {
  test("a path that never existed throws NOT_FOUND", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/notes/plan.md", content: "v1" });

    const err = await log(ctx, { path: "/notes/plna.md" }).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toBe("File not found: /notes/plna.md");
    expect(err.path).toBe("/notes/plna.md");
  });

  test("a deleted file still returns its history", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/notes/plan.md", content: "v1" });
    await rm(ctx, { path: "/notes/plan.md" });

    const result = await log(ctx, { path: "/notes/plan.md" });
    expect(result.versions.map((v) => v.operation)).toEqual(["delete", "write"]);
  });

  test("a deleted file with limit 1 returns only its delete entry", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/notes/plan.md", content: "v1" });
    await rm(ctx, { path: "/notes/plan.md" });

    const result = await log(ctx, { path: "/notes/plan.md", limit: 1 });
    expect(result.versions.map((v) => v.operation)).toEqual(["delete"]);
  });
});
