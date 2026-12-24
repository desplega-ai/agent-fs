// `get_attr` of a folder: the mount asks for each part of a path, about once a second.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createTestDb, MockS3Client } from "../../../../core/src/test-utils.js";
import { createUser, getS3Key, listDrives, listUserOrgs, schema } from "../../../../core/src/index.js";
import { dispatchIpc, type IpcContext } from "../handlers.js";

let ctx: IpcContext & { s3: any };
let drive: string;
let orgId: string;

beforeEach(async () => {
  const db = createTestDb();
  const { user, apiKey } = await createUser(db, { email: "attr@example.com" });
  orgId = (await listUserOrgs(db, user.id))[0].id;
  drive = (await listDrives(db, orgId))[0].id;
  ctx = { db, s3: new MockS3Client(), embeddingProvider: null, resolveApiKey: () => apiKey };
  for (const path of ["/docs/deep/a.md", "/docs/b.md", "/docs/c.md"]) {
    const res: any = await dispatchIpc(ctx, { op: "open_write", drive, path, base_version: 0, bytes: Buffer.from("x") });
    expect(res.open_write.version).toBe(1);
  }
});
afterEach(() => ctx.db.close());

const kind = async (path: string) => {
  const res: any = await dispatchIpc(ctx, { op: "get_attr", drive, path });
  return res.attr?.kind ?? res.error.http_status;
};

test("a folder is a Dir and costs no listing of its entries", async () => {
  const lists: unknown[] = [];
  const listObjects = ctx.s3.listObjects.bind(ctx.s3);
  ctx.s3.listObjects = (...args: unknown[]) => (lists.push(args), listObjects(...args));
  expect(await kind("/docs")).toBe("Dir");
  expect(await kind("/docs/deep")).toBe("Dir");
  expect(await kind("/")).toBe("Dir");
  expect(await kind("/docs/b.md")).toBe("File");
  expect(lists).toEqual([]);
});

test("the start of a folder name, a missing name and a name below a file are not found", async () => {
  expect([await kind("/doc"), await kind("/none"), await kind("/docs/b.md/x")]).toEqual([404, 404, 404]);
});

test("a folder goes away with its last file", async () => {
  await dispatchIpc(ctx, { op: "unlink", drive, path: "/docs/deep/a.md" });
  expect(await kind("/docs/deep")).toBe(404);
  expect(await kind("/docs")).toBe("Dir");
});

test("a folder that only storage knows is still a Dir", async () => {
  await ctx.s3.putObject(getS3Key(orgId, drive, "/copied-in/x.md"), Buffer.from("x"));
  expect(await kind("/copied-in")).toBe("Dir");
});

// The mount does not upload a file that is overwritten with bytes of this hash.
test("a file has the hash of its bytes, and none while an unfinished write may have replaced them", async () => {
  const attr = async () => ((await dispatchIpc(ctx, { op: "get_attr", drive, path: "/docs/b.md" })) as any).attr;
  expect(await attr()).toMatchObject({ version: 1, content_hash: createHash("sha256").update("x").digest("hex") });
  await ctx.db.insert(schema.storageIntents)
    .values({ orgId, driveId: drive, path: "/docs/b.md", op: "write", author: "a", createdAt: new Date() }).run();
  expect(await attr()).toMatchObject({ version: 1, content_hash: null });
});
