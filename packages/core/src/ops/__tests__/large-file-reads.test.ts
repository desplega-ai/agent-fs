import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { schema } from "../../db/index.js";
import { createTestContext, MockS3Client } from "../../test-utils.js";
import { cat } from "../cat.js";
import { cp } from "../cp.js";
import { mv } from "../mv.js";
import { readForSearch } from "../read-for-search.js";
import { reindex } from "../reindex.js";
import { reconcileStorageIntents } from "../storage-intent.js";
import { tail } from "../tail.js";
import { createVersion, getS3Key } from "../versioning.js";

// A video or a log can be larger than the server's memory. These ops read it
// as a stream, and none of them may ask storage for the whole body at once.

const CHUNK = 7;

/** Storage that refuses whole reads and hands every body out in 7-byte chunks. */
class StreamOnlyS3 extends MockS3Client {
  chunksRead = 0;
  cancelled = 0;

  override async getObject(): Promise<never> {
    throw new Error("whole file read into memory");
  }

  override async getObjectStream(key: string) {
    const { body, ...info } = await super.getObject(key);
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        if (at >= body.length) return controller.close();
        this.chunksRead++;
        controller.enqueue(body.slice(at, (at += CHUNK)));
      },
      cancel: () => void this.cancelled++,
    }, { highWaterMark: 0 });
    return { ...info, body: stream };
  }
}

async function setup() {
  const t = await createTestContext();
  const s3 = new StreamOnlyS3();
  const ctx = { ...t.ctx, s3 };
  const key = (path: string) => getS3Key(ctx.orgId, ctx.driveId, path);
  const put = (path: string, body: string | Uint8Array, type: string) => s3.putObject(key(path), body, undefined, type);
  const head = (path: string) => t.db.select().from(schema.fileVersions)
    .where(and(eq(schema.fileVersions.path, path), eq(schema.fileVersions.driveId, ctx.driveId)))
    .orderBy(desc(schema.fileVersions.version)).limit(1).get();
  const text = (path: string) => t.db.search.documentContent({ path, driveId: ctx.driveId });
  return { ctx, db: t.db, s3, key, put, head, text };
}

const sha = (body: string | Uint8Array) => createHash("sha256").update(body).digest("hex");
// Not UTF-8 from the second chunk on, and no NUL byte.
const BINARY = new Uint8Array(400).fill(65).fill(0xff, 10);
const TEXT = "erste Zeile äöü\nzweite 日本語 Zeile\n\nvierte 😀\nletzte";

describe("cat and tail of a streamed file", () => {
  const lines = TEXT.split("\n");
  for (const end of ["", "\n"]) {
    test(`give the same lines as the whole text ${end ? "with" : "without"} a last newline`, async () => {
      const { ctx, put } = await setup();
      await put("/a.log", TEXT + end, "application/octet-stream");
      for (let offset = 0; offset <= lines.length + 1; offset++) {
        for (let limit = 1; limit <= lines.length + 1; limit++) {
          const wanted = lines.slice(offset, offset + limit);
          const last = wanted.length > 0 && offset + limit >= lines.length;
          expect(await cat(ctx, { path: "/a.log", offset, limit })).toEqual({
            content: wanted.join("\n") + (last ? end : ""),
            totalLines: lines.length,
            truncated: offset + limit < lines.length,
          });
        }
      }
      for (let n = 1; n <= lines.length + 1; n++) {
        expect(await tail(ctx, { path: "/a.log", lines: n })).toEqual({
          content: lines.slice(-n).join("\n") + end,
          totalLines: lines.length,
          truncated: n < lines.length,
        });
      }
    });
  }

  test("an empty file is one empty line", async () => {
    const { ctx, put } = await setup();
    await put("/a.txt", "", "text/plain");
    const empty = { content: "", totalLines: 1, truncated: false };
    expect(await cat(ctx, { path: "/a.txt" })).toEqual(empty);
    expect(await tail(ctx, { path: "/a.txt" })).toEqual(empty);
  });

  test("cat stops reading a file that is not text", async () => {
    const { ctx, s3, put } = await setup();
    const files: [string, string | Uint8Array, string, number][] = [
      ["/v.mp4", "x".repeat(400), "video/mp4", 1],
      ["/v.ts", BINARY, "text/plain", 2],
      ["/nul", "x".repeat(20) + "\0" + "x".repeat(400), "application/octet-stream", 3],
    ];
    for (const [path, body, type, chunks] of files) {
      await put(path, body, type);
      Object.assign(s3, { chunksRead: 0, cancelled: 0 });
      await expect(cat(ctx, { path })).rejects.toThrow("not readable as text");
      expect({ path, read: s3.chunksRead, cancelled: s3.cancelled }).toEqual({ path, read: chunks, cancelled: 1 });
    }
    // Control bytes count over the whole file, not over its first chunk.
    await put("/few", "\x01\x01" + "x".repeat(400), "application/octet-stream");
    expect((await cat(ctx, { path: "/few" })).totalLines).toBe(1);
    await put("/many", "x".repeat(400) + "\x01".repeat(9), "application/octet-stream");
    await expect(cat(ctx, { path: "/many" })).rejects.toThrow("not readable as text");
  });
});

describe("reads for the version row and the search index", () => {
  test("keep the bytes of text only, and hash every byte", async () => {
    const { s3, put, key } = await setup();
    const files: [string, string | Uint8Array<ArrayBuffer>, string, boolean][] = [
      ["/a.md", TEXT, "text/markdown", true],
      ["/a.pdf", BINARY, "application/pdf", true],
      ["/v.mp4", "text in a video", "video/mp4", false],
      ["/a.dat", BINARY, "application/octet-stream", false],
      ["/disk.img", new Uint8Array(100), "application/octet-stream", false],
      ["/v.ts", BINARY, "text/plain", false],
    ];
    for (const [path, body, type, kept] of files) {
      await put(path, body, type);
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      const read = await readForSearch(s3, key(path), { hash: true });
      expect({ path, ...read }).toMatchObject({ path, contentType: type, size: bytes.length, contentHash: sha(bytes) });
      expect(read.body).toEqual(kept ? bytes : null);
    }
  });

  for (const [name, op] of [["cp", cp], ["mv", mv]] as const) {
    test(`${name} hashes a copy with a new etag as a stream`, async () => {
      const { ctx, put, head, text } = await setup();
      await put("/v.mp4", BINARY, "video/mp4");
      await put("/a.dat", BINARY, "application/octet-stream");
      await put("/a.log", TEXT, "application/octet-stream");
      await op(ctx, { from: "/v.mp4", to: "/w.mp4" });
      await op(ctx, { from: "/a.dat", to: "/b.dat" });
      await op(ctx, { from: "/a.log", to: "/b.log" });
      expect([(await head("/w.mp4"))?.contentHash, await text("/w.mp4")]).toEqual([sha(BINARY), null]);
      expect([(await head("/b.dat"))?.contentHash, await text("/b.dat")]).toEqual([sha(BINARY), null]);
      expect([(await head("/b.log"))?.contentHash, await text("/b.log")]).toEqual([sha(TEXT), TEXT]);
    });
  }

  test("the sweep settles a file left by a failed upload as a stream", async () => {
    const { ctx, db, s3, put, head, text } = await setup();
    for (const [path, body, type] of [["/v.mp4", BINARY, "video/mp4"], ["/a.md", TEXT, "text/markdown"]] as const) {
      await put(path, body, type);
      await db.insert(schema.storageIntents)
        .values({ orgId: ctx.orgId, driveId: ctx.driveId, path, op: "write", author: ctx.userId, createdAt: new Date(0) }).run();
    }
    expect(await reconcileStorageIntents({ db, s3 })).toBe(2);
    expect(await head("/v.mp4")).toMatchObject({ contentHash: sha(BINARY), size: BINARY.length });
    expect(await text("/v.mp4")).toBeNull();
    expect(await head("/a.md")).toMatchObject({ contentHash: sha(TEXT), size: Buffer.byteLength(TEXT) });
    expect(await text("/a.md")).toBe(TEXT);
  });

  test("reindex reads a video no further than its type", async () => {
    const { ctx, s3, put, text } = await setup();
    await put("/v.mp4", BINARY, "video/mp4");
    await put("/a.md", TEXT, "text/markdown");
    for (const path of ["/v.mp4", "/a.md"]) await createVersion(ctx, { path, s3VersionId: "", operation: "write" });
    s3.chunksRead = 0;
    await reindex(ctx, {});
    expect(await text("/v.mp4")).toBeNull();
    expect(await text("/a.md")).toBe(TEXT);
    expect(s3.chunksRead).toBeLessThanOrEqual(1 + Math.ceil(Buffer.byteLength(TEXT) / CHUNK));
    expect(s3.cancelled).toBe(1);
  });
});
