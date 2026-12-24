import { describe, test, expect } from "bun:test";
import { eq, and } from "drizzle-orm";
import { cat } from "../cat.js";
import { rm } from "../rm.js";
import { reconcileStorageIntents } from "../storage-intent.js";
import { write } from "../write.js";
import { schema } from "../../db/index.js";
import { createTestContext, type MockS3Client } from "../../test-utils.js";

describe("write op — content-hash dedup short-circuit", () => {
  test("identical content with matching expectedVersion → deduped, no new version", async () => {
    const { ctx, db, s3 } = await createTestContext();

    // v1
    const first = await write(ctx, {
      path: "/dedup.txt",
      content: "hello world",
    });
    expect(first.version).toBe(1);
    expect(first.deduped).toBe(false);
    expect(first.contentHash).toMatch(/^[0-9a-f]{64}$/);

    // Count rows + s3 puts before second call
    const versionsBefore = await db
      .select()
      .from(schema.fileVersions)
      .where(
        and(
          eq(schema.fileVersions.path, "/dedup.txt"),
          eq(schema.fileVersions.driveId, ctx.driveId)
        )
      )
      .all();
    expect(versionsBefore.length).toBe(1);

    // Wrap s3.putObject to count calls during the dedup attempt
    let s3Puts = 0;
    const origPut = s3.putObject.bind(s3);
    (s3 as any).putObject = (...args: any[]) => {
      s3Puts += 1;
      return origPut(...(args as Parameters<typeof origPut>));
    };

    // Identical content with matching expectedVersion → dedup
    const second = await write(ctx, {
      path: "/dedup.txt",
      content: "hello world",
      expectedVersion: 1,
    });

    expect(second.deduped).toBe(true);
    expect(second.version).toBe(1); // unchanged
    expect(second.contentHash).toBe(first.contentHash);
    expect(s3Puts).toBe(0); // short-circuit hit, no S3 call

    // No new file_versions row
    const versionsAfter = await db
      .select()
      .from(schema.fileVersions)
      .where(
        and(
          eq(schema.fileVersions.path, "/dedup.txt"),
          eq(schema.fileVersions.driveId, ctx.driveId)
        )
      )
      .all();
    expect(versionsAfter.length).toBe(1);
    expect(versionsAfter[0].version).toBe(1);
  });

  test("different content with matching expectedVersion → creates v2", async () => {
    const { ctx } = await createTestContext();

    await write(ctx, { path: "/d2.txt", content: "v1" });
    const second = await write(ctx, {
      path: "/d2.txt",
      content: "v2",
      expectedVersion: 1,
    });

    expect(second.version).toBe(2);
    expect(second.deduped).toBe(false);
  });

  test("identical content without expectedVersion → NOT deduped (always creates new version)", async () => {
    // Without expectedVersion the caller hasn't proven they read head,
    // so we can't safely short-circuit; the write goes through normally.
    const { ctx } = await createTestContext();

    await write(ctx, { path: "/d3.txt", content: "same" });
    const second = await write(ctx, { path: "/d3.txt", content: "same" });

    expect(second.version).toBe(2);
    expect(second.deduped).toBe(false);
  });
});

/** Runs `op` while the storage call `method` lands but its answer is lost, as on a reset connection. */
async function loseAnswer(s3: MockS3Client, method: "putObject" | "deleteObject", op: () => Promise<unknown>) {
  const real = (s3 as any)[method].bind(s3);
  (s3 as any)[method] = async (...args: unknown[]) => {
    await real(...args);
    throw new Error("socket hang up");
  };
  try {
    await expect(op()).rejects.toThrow("socket hang up");
  } finally {
    (s3 as any)[method] = real;
  }
}

describe("dedup short-circuit while an earlier op on the path is unsettled", () => {
  const cases = [
    ["a write", "putObject", (ctx: any) => write(ctx, { path: "/f.txt", content: "B" })],
    ["an rm", "deleteObject", (ctx: any) => rm(ctx, { path: "/f.txt" })],
  ] as const;
  for (const [name, method, op] of cases) {
    test(`a rewrite of the head's content is stored after ${name} whose answer was lost`, async () => {
      const { ctx, db, s3 } = await createTestContext();
      const versions = () => db.select().from(schema.fileVersions).where(eq(schema.fileVersions.path, "/f.txt")).all();
      await write(ctx, { path: "/f.txt", content: "A" });
      await loseAnswer(s3, method, () => op(ctx));
      // Storage changed, the head row still says A, and the intent row waits for the sweep.
      expect(await db.select().from(schema.storageIntents).all()).toHaveLength(1);

      const again = await write(ctx, { path: "/f.txt", content: "A", expectedVersion: 1 });
      expect(again).toMatchObject({ version: 2, deduped: false });

      expect(await reconcileStorageIntents({ db, s3 })).toBe(1);
      expect((await cat(ctx, { path: "/f.txt" })).content).toBe("A");
      expect((await versions()).map((v) => [v.version, v.contentHash])).toEqual([[1, again.contentHash!], [2, again.contentHash!]]);
      expect(await db.select().from(schema.storageIntents).all()).toHaveLength(0);
    });
  }

  test("an unsettled op on another path or drive does not stop the short-circuit", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await write(ctx, { path: "/f.txt", content: "A" });
    await loseAnswer(s3, "putObject", () => write(ctx, { path: "/other.txt", content: "B" }));
    await db.insert(schema.storageIntents).values({
      orgId: ctx.orgId, driveId: "another-drive", path: "/f.txt", op: "write", author: ctx.userId, createdAt: new Date(),
    }).run();
    let puts = 0;
    const put = s3.putObject.bind(s3);
    s3.putObject = (...args) => { puts++; return put(...args); };
    expect(await write(ctx, { path: "/f.txt", content: "A", expectedVersion: 1 })).toMatchObject({ version: 1, deduped: true });
    expect(puts).toBe(0);
  });
});
