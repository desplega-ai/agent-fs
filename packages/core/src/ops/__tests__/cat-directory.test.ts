import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { NotFoundError, ValidationError } from "../../errors.js";
import { write } from "../write.js";
import { rm } from "../rm.js";
import { cat } from "../cat.js";
import { tail } from "../tail.js";

// A folder has no object of its own, so reading one used to fail like a
// missing file. cat and tail must say it is a folder, and still report a
// missing path as NOT_FOUND.

const reads = [
  ["cat", (ctx: any, path: string) => cat(ctx, { path })],
  ["tail", (ctx: any, path: string) => tail(ctx, { path })],
] as const;

describe.each(reads)("%s on a folder or a missing path", (_name, read) => {
  test("a folder throws VALIDATION_ERROR that names it a directory", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/notes/plan.md", content: "hi\n" });

    const err = await read(ctx, "/notes").catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.code).toBe("VALIDATION_ERROR");
    expect(err.message).toBe("Path is a directory: /notes");
    expect(err.field).toBe("path");
    expect(err.suggestion).toBe("Use `agent-fs ls /notes` to list its contents");
  });

  test("a folder with a trailing slash is normalized and named a directory", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/notes/deep/plan.md", content: "hi\n" });

    const err = await read(ctx, "/notes/").catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toBe("Path is a directory: /notes");
  });

  test("the ls suggestion quotes a folder name with spaces or quotes", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/team notes/plan.md", content: "hi\n" });
    await write(ctx, { path: "/bob's notes/plan.md", content: "hi\n" });

    const spaced = await read(ctx, "/team notes").catch((e) => e);
    expect(spaced).toBeInstanceOf(ValidationError);
    expect(spaced.message).toBe("Path is a directory: /team notes");
    expect(spaced.suggestion).toBe("Use `agent-fs ls '/team notes'` to list its contents");

    const quoted = await read(ctx, "/bob's notes").catch((e) => e);
    expect(quoted.suggestion).toBe("Use `agent-fs ls '/bob'\\''s notes'` to list its contents");
  });

  test("a path that never existed throws NOT_FOUND", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/notes/plan.md", content: "hi\n" });

    const err = await read(ctx, "/notes/missing.md").catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toBe("File not found: /notes/missing.md");
    expect(err.path).toBe("/notes/missing.md");
  });

  test("a folder whose last file was removed throws NOT_FOUND", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/gone/a.md", content: "hi\n" });
    await rm(ctx, { path: "/gone/a.md" });

    await expect(read(ctx, "/gone")).rejects.toBeInstanceOf(NotFoundError);
  });

  test("a file still reads", async () => {
    const { ctx } = await createTestContext();
    await write(ctx, { path: "/notes/plan.md", content: "one\ntwo\n" });

    const result = await read(ctx, "/notes/plan.md");
    expect(result.content).toBe("one\ntwo\n");
  });
});
