import { expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "../../db/index.js";
import { createTestContext } from "../../test-utils.js";
import { getS3Key } from "../versioning.js";
import { glob } from "../glob.js";
import { write } from "../write.js";

// One match of many is looked up by path, and "**" reads the index range of the folder.
test.each([
  { read: "a path lookup", pattern: "**/f1.md", files: ["/Docs/f1.md"] },
  { read: "an index range", pattern: "**", files: Array.from({ length: 9 }, (_, i) => `/Docs/f${i}.md`) },
])("size and date come from the drive's live row with $read", async ({ pattern, files }) => {
  const { ctx, db } = createTestContext();
  const modifiedAt = new Date(1_000_000);
  for (let i = 0; i < 9; i++) await write(ctx, { path: `/Docs/f${i}.md`, content: "text" });
  db.update(schema.files).set({ size: 77, modifiedAt }).run();
  // The same path in another drive, and another spelling in this one, have their own rows.
  const row = db.select().from(schema.files).where(eq(schema.files.path, "/Docs/f1.md")).get()!;
  db.$client.exec("PRAGMA foreign_keys=OFF");
  db.insert(schema.files).values([{ ...row, driveId: "another", size: 1 }, { ...row, path: "/docs/f1.md", size: 2 }]).run();

  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1);
  expect((await glob(ctx, { pattern, path: "/Docs" })).matches.sort(byPath))
    .toEqual(files.map((path) => ({ path, size: 77, modifiedAt })));

  // A deleted row does not describe the stored object.
  db.update(schema.files).set({ isDeleted: true }).where(eq(schema.files.path, "/Docs/f1.md")).run();
  const stored = await ctx.s3.headObject(getS3Key(ctx.orgId, ctx.driveId, "/Docs/f1.md"));
  // The first glob above started a comparison; this one is over a minute later.
  setSystemTime(new Date(Date.now() + 61_000));
  await glob(ctx, { pattern, path: "/Docs" });
  await Bun.sleep(20);
  setSystemTime();
  const match = (await glob(ctx, { pattern, path: "/Docs" })).matches.find((m) => m.path === "/Docs/f1.md");
  expect(match).toMatchObject({ size: stored.size });
});
