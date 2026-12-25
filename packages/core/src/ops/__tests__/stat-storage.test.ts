import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "../../db/index.js";
import { NotFoundError } from "../../errors.js";
import { LocalStorageAdapter } from "../../storage/local-adapter.js";
import { createTestContext, MockS3Client } from "../../test-utils.js";
import type { OpContext } from "../types.js";
import { append } from "../append.js";
import { cp } from "../cp.js";
import { edit } from "../edit.js";
import { mv } from "../mv.js";
import { revert } from "../revert.js";
import { rm } from "../rm.js";
import { stat } from "../stat.js";
import { getS3Key } from "../versioning.js";
import { write } from "../write.js";

/** An object store whose HEAD returns the etag of the write, as S3 does. */
class EtagS3 extends MockS3Client {
  heads = 0;
  private etags = new Map<string, string>();

  override async putObject(...args: Parameters<MockS3Client["putObject"]>) {
    const result = await super.putObject(...args);
    this.etags.set(args[0], result.etag!);
    return result;
  }

  override async headObject(key: string) {
    this.heads++;
    return { ...(await super.headObject(key)), etag: this.etags.get(key) };
  }
}

let s3: EtagS3;
let ctx: OpContext;

beforeEach(async () => {
  s3 = new EtagS3({ versioningEnabled: true });
  ctx = { ...(await createTestContext()).ctx, s3 };
});

/** stat without a storage call, and what storage would have said. */
async function statFromDb(path: string) {
  const before = s3.heads;
  const result = await stat(ctx, { path });
  expect(s3.heads).toBe(before);
  const stored = await ctx.s3.headObject(getS3Key(ctx.orgId, ctx.driveId, path));
  expect(result).toMatchObject({ size: stored.size, contentType: stored.contentType, etag: stored.etag });
  return result;
}

describe("stat and storage", () => {
  test("a live file is answered from the database after every kind of write", async () => {
    await write(ctx, { path: "/a.md", content: "one" });
    await statFromDb("/a.md");
    await edit(ctx, { path: "/a.md", old_string: "one", new_string: "two two" });
    await statFromDb("/a.md");
    await append(ctx, { path: "/a.md", content: " three" });
    await statFromDb("/a.md");
    await revert(ctx, { path: "/a.md", version: 1 });
    await statFromDb("/a.md");
    await cp(ctx, { from: "/a.md", to: "/b.html" });
    await statFromDb("/b.html");
    await mv(ctx, { from: "/b.html", to: "/c.txt" });
    await statFromDb("/c.txt");
  });

  test("an object with no database row is answered from storage", async () => {
    await ctx.s3.putObject(getS3Key(ctx.orgId, ctx.driveId, "/raw.txt"), "abc", undefined, "text/plain");
    expect(await stat(ctx, { path: "/raw.txt" })).toMatchObject({ size: 3, author: "unknown" });
    expect(s3.heads).toBe(1);
  });

  test("an unfinished write is answered from storage", async () => {
    await write(ctx, { path: "/a.txt", content: "old" });
    await ctx.s3.putObject(getS3Key(ctx.orgId, ctx.driveId, "/a.txt"), "newer bytes", undefined, "text/plain");
    await ctx.db.insert(schema.storageIntents)
      .values({ orgId: ctx.orgId, driveId: ctx.driveId, path: "/a.txt", op: "write", author: ctx.userId, createdAt: new Date() })
      .run();
    const result = await stat(ctx, { path: "/a.txt" });
    expect(result.size).toBe("newer bytes".length);
    expect(result.contentHash).toBeUndefined();
    expect(s3.heads).toBe(1);
  });

  test("a deleted file and a missing file are NOT_FOUND", async () => {
    await write(ctx, { path: "/a.txt", content: "x" });
    await rm(ctx, { path: "/a.txt" });
    await expect(stat(ctx, { path: "/a.txt" })).rejects.toThrow(NotFoundError);
    await expect(stat(ctx, { path: "/never.txt" })).rejects.toThrow(NotFoundError);
  });

  test("the local backend is asked, because its HEAD has another etag than its write", async () => {
    const root = mkdtempSync(join(tmpdir(), "afs-stat-"));
    try {
      const local: OpContext = { ...ctx, s3: new LocalStorageAdapter({ root }) };
      await write(local, { path: "/a.txt", content: "x" });
      const stored = await local.s3.headObject(getS3Key(ctx.orgId, ctx.driveId, "/a.txt"));
      expect((await stat(local, { path: "/a.txt" })).etag).toBe(stored.etag!);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
