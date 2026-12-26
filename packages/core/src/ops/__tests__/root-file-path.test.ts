import { describe, expect, test } from "bun:test";
import { schema } from "../../db/index.js";
import { ValidationError } from "../../errors.js";
import { createTestContext } from "../../test-utils.js";
import { dispatchOp } from "../index.js";
import { assertFilePath } from "../paths.js";
import type { OpContext } from "../types.js";
import { createVersion, getS3Key } from "../versioning.js";
import { writeRaw } from "../write.js";

const ROOTS = ["/", "", "//", "///", "/.", "/./"];

async function setup() {
  const { ctx, s3 } = await createTestContext({ versioningEnabled: true });
  await dispatchOp(ctx, "write", { path: "/notes.md", content: "keep me" });
  return { ctx, s3 };
}

async function namesInRoot(ctx: OpContext) {
  const { entries } = (await dispatchOp(ctx, "ls", { path: "/" })) as { entries: Array<{ name: string }> };
  return entries.map((entry) => entry.name).sort();
}

async function contentOf(ctx: OpContext, path: string) {
  return ((await dispatchOp(ctx, "cat", { path })) as { content: string }).content;
}

async function expectRootRefused(attempt: Promise<unknown>, field = "path") {
  const error = await attempt.catch((e) => e);
  expect(error).toBeInstanceOf(ValidationError);
  expect(error).toMatchObject({ message: "Path must name a file, not the drive root", field });
}

async function storeFileAtRoot({ ctx, s3 }: Awaited<ReturnType<typeof setup>>) {
  const { versionId } = await s3.putObject(getS3Key(ctx.orgId, ctx.driveId, "/"), "hidden");
  return createVersion(ctx, { path: "/", s3VersionId: versionId ?? "", operation: "write", size: 6 });
}

test.each(["/notes.md", "/.hidden", "/...", "/docs/.hidden"])("assertFilePath accepts %p", (path) => {
  expect(() => assertFilePath(path)).not.toThrow();
});

describe.each(ROOTS)("%p as the path of a new file", (root) => {
  test("write, write-raw and upload-start refuse it", async () => {
    const { ctx } = await setup();
    await expectRootRefused(dispatchOp(ctx, "write", { path: root, content: "x" }));
    await expectRootRefused(writeRaw(ctx, { path: root, bytes: new TextEncoder().encode("x") }));
    await expectRootRefused(dispatchOp(ctx, "upload-start", { path: root, size: 1 }));
    expect(await namesInRoot(ctx)).toEqual(["notes.md"]);
  });

  test.each(["mv", "cp"])("%s refuses it and leaves the source alone", async (op) => {
    const { ctx } = await setup();
    await expectRootRefused(dispatchOp(ctx, op, { from: "/notes.md", to: root }), "to");
    expect(await namesInRoot(ctx)).toEqual(["notes.md"]);
    expect(await contentOf(ctx, "/notes.md")).toBe("keep me");
  });
});

describe("a file stored at the drive root before it was refused", () => {
  test("can still be moved to a real name", async () => {
    const drive = await setup();
    await storeFileAtRoot(drive);
    await dispatchOp(drive.ctx, "mv", { from: "/", to: "/recovered.md" });
    expect(await namesInRoot(drive.ctx)).toEqual(["notes.md", "recovered.md"]);
    expect(await contentOf(drive.ctx, "/recovered.md")).toBe("hidden");
  });

  test("does not come back through revert", async () => {
    const drive = await setup();
    const version = await storeFileAtRoot(drive);
    await dispatchOp(drive.ctx, "rm", { path: "/" });
    await expectRootRefused(dispatchOp(drive.ctx, "revert", { path: "/", version }));
    await expect(contentOf(drive.ctx, "/")).rejects.toMatchObject({ message: "Path is a directory: /" });
  });

  test("an upload started there can be aborted but not finished", async () => {
    const { ctx, s3 } = await setup();
    const key = getS3Key(ctx.orgId, ctx.driveId, "/");
    const uploadId = await s3.createMultipartUpload(key);
    await ctx.db
      .insert(schema.multipartUploads)
      .values({ orgId: ctx.orgId, driveId: ctx.driveId, path: "/", uploadId, userId: ctx.userId, createdAt: new Date() })
      .run();
    s3.uploadPart(key, uploadId, 1, "x");

    await expectRootRefused(dispatchOp(ctx, "upload-finish", { path: "/", uploadId, size: 1 }));
    expect(await dispatchOp(ctx, "upload-abort", { path: "/", uploadId })).toMatchObject({ aborted: true });
  });
});

test("the drive root still works for ls, tree and grep, and dotfiles for write, mv and cp", async () => {
  const { ctx } = await setup();
  await dispatchOp(ctx, "write", { path: "/.hidden", content: "keep me" });
  await dispatchOp(ctx, "cp", { from: "/.hidden", to: "/.copy" });
  await dispatchOp(ctx, "mv", { from: "/.hidden", to: "/docs/.moved" });
  expect(await namesInRoot(ctx)).toEqual([".copy", "docs", "notes.md"]);
  expect(JSON.stringify(await dispatchOp(ctx, "tree", { path: "/" }))).toContain(".moved");
  const { matches } = (await dispatchOp(ctx, "grep", { pattern: "keep me", path: "/" })) as { matches: unknown[] };
  expect(matches).toHaveLength(3);
});
