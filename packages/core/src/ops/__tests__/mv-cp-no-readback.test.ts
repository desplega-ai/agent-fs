import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { schema } from "../../db/index.js";
import { createTestContext, MockS3Client } from "../../test-utils.js";
import { cp } from "../cp.js";
import { mv } from "../mv.js";
import { write } from "../write.js";
import { getS3Key } from "../versioning.js";

// cp and mv take the copy's hash and search text from the database when the
// etag of the copy proves them, and read the copy back in every other case.

/** Etags as S3 makes them: the MD5 of the bytes, for a put and for a copy. */
class EtagS3 extends MockS3Client {
  override async putObject(...args: Parameters<MockS3Client["putObject"]>) {
    return { ...(await super.putObject(...args)), etag: `"${createHash("md5").update(args[1]).digest("hex")}"` };
  }
}

async function setup() {
  const t = await createTestContext();
  const s3 = new EtagS3();
  const ctx = { ...t.ctx, s3 };
  const calls: string[] = [];
  for (const m of ["headObject", "getObject", "copyObject", "deleteObject"] as const) {
    const real = (s3[m] as (...a: unknown[]) => Promise<unknown>).bind(s3);
    spyOn(s3, m).mockImplementation(((...a: unknown[]) => { calls.push(m.replace("Object", "")); return real(...a); }) as never);
  }
  const row = async (path: string) => (await t.db.select().from(schema.fileVersions)
    .where(and(eq(schema.fileVersions.path, path), eq(schema.fileVersions.driveId, ctx.driveId)))
    .orderBy(desc(schema.fileVersions.version)).limit(1).get())!;
  const text = (path: string) => t.db.search.documentContent({ path, driveId: ctx.driveId });
  const key = (path: string) => getS3Key(ctx.orgId, ctx.driveId, path);
  return { ctx, db: t.db, s3, calls, row, text, key };
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

for (const [name, op, after] of [["cp", cp, []], ["mv", mv, ["delete"]]] as const) {
  describe(name, () => {
    test("a text file is not read back", async () => {
      const { ctx, calls, row, text } = await setup();
      await write(ctx, { path: "/a.md", content: "héllo wörld" });
      await op(ctx, { from: "/a.md", to: "/b.md" });
      expect(calls).toEqual(["head", "copy", ...after]);
      expect(await row("/b.md")).toMatchObject({ contentHash: sha("héllo wörld"), size: Buffer.byteLength("héllo wörld") });
      expect(await text("/b.md")).toBe("héllo wörld");
    });

    test("a type without text is not read back", async () => {
      const { ctx, calls, row, text } = await setup();
      await write(ctx, { path: "/v.mp4", content: "frames" });
      await op(ctx, { from: "/v.mp4", to: "/w.mp4" });
      expect(calls).toEqual(["head", "copy", ...after]);
      expect((await row("/w.mp4")).contentHash).toBe(sha("frames"));
      expect(await text("/w.mp4")).toBeNull();
    });

    test("bytes written to the bucket behind the database are read back", async () => {
      const { ctx, s3, calls, row, text, key } = await setup();
      await write(ctx, { path: "/a.md", content: "recorded" });
      await s3.putObject(key("/a.md"), "changed in the bucket", undefined, "text/markdown");
      await op(ctx, { from: "/a.md", to: "/b.md" });
      expect(calls).toEqual(["head", "copy", "get", ...after]);
      expect(await row("/b.md")).toMatchObject({ contentHash: sha("changed in the bucket"), size: 21 });
      expect(await text("/b.md")).toBe("changed in the bucket");
    });

    test("search text that is not the recorded file is never reused", async () => {
      const { ctx, db, calls, text } = await setup();
      await write(ctx, { path: "/a.md", content: "current" });
      // A crash after the version row and before indexing leaves the older text.
      await db.search.putDocument({ path: "/a.md", driveId: ctx.driveId, content: "older" });
      await op(ctx, { from: "/a.md", to: "/b.md" });
      expect(calls).toEqual(["head", "copy", "get", ...after]);
      expect(await text("/b.md")).toBe("current");
    });

    test("an HTML page renamed to text is indexed as its source", async () => {
      const { ctx, calls, text } = await setup();
      await write(ctx, { path: "/a.html", content: "<p>hello</p>" });
      expect(await text("/a.html")).toBe("hello");
      await op(ctx, { from: "/a.html", to: "/b.txt" });
      expect(calls).toContain("get");
      expect(await text("/b.txt")).toBe("<p>hello</p>");
    });

    test("a row without a hash or an etag proves nothing", async () => {
      for (const missing of [{ contentHash: null }, { etag: null }]) {
        const { ctx, db, calls, row } = await setup();
        await write(ctx, { path: "/a.md", content: "old row" });
        await db.update(schema.fileVersions).set(missing).run();
        await op(ctx, { from: "/a.md", to: "/b.md" });
        expect(calls).toEqual(["head", "copy", "get", ...after]);
        expect((await row("/b.md")).contentHash).toBe(sha("old row"));
      }
    });
  });
}
