import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { createTestContext } from "../../test-utils.js";
import { schema } from "../../db/index.js";
import type { EmbeddingProvider } from "../../search/embeddings/provider.js";
import { indexedContent } from "../../search/fts.js";
import { write, writeRaw } from "../write.js";
import { mv } from "../mv.js";

const PDF = join(import.meta.dir, "../../search/__tests__/fixtures/text.pdf");

/** A context whose provider answers only after `release()`, and records each request. */
function setup() {
  const { ctx, db, s3 } = createTestContext();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const requests: string[][] = [];
  ctx.embeddingProvider = {
    name: "fake", model: "fake", dimensions: 768,
    embedDocuments: async (texts: string[]) => {
      requests.push(texts);
      await gate;
      return texts.map(() => new Array(768).fill(0.1));
    },
    embedQuery: async () => new Array(768).fill(0.1),
  } as unknown as EmbeddingProvider;
  const status = (path: string) => db.select({ s: schema.files.embeddingStatus }).from(schema.files)
    .where(and(eq(schema.files.path, path), eq(schema.files.driveId, ctx.driveId))).get()?.s;
  const settled = async (path: string) => {
    for (let i = 0; i < 250 && status(path) === "pending"; i++) await Bun.sleep(20);
    return status(path);
  };
  const chunks = (path: string) => db.select().from(schema.contentChunks)
    .where(eq(schema.contentChunks.filePath, path)).orderBy(asc(schema.contentChunks.chunkIndex)).all();
  return { ctx, s3, release, requests, status, settled, chunks };
}

describe("mv and text embeddings", () => {
  test("a text file moved before its embedding ran is embedded at its new path", async () => {
    const { ctx, release, status, settled, chunks } = setup();
    await write(ctx, { path: "/a.md", content: "hello world" });
    await mv(ctx, { from: "/a.md", to: "/b.md" });
    expect(status("/b.md")).toBe("pending");
    release();
    expect(await settled("/b.md")).toBe("indexed");
    expect(chunks("/b.md").map((c) => c.content)).toEqual(["hello world"]);
    expect(chunks("/a.md")).toEqual([]);
  });

  test("a PDF moved before its embedding ran is embedded at its new path, with page numbers", async () => {
    const { ctx, release, status, settled, chunks } = setup();
    await writeRaw(ctx, { path: "/a.pdf", bytes: new Uint8Array(await Bun.file(PDF).arrayBuffer()) });
    await mv(ctx, { from: "/a.pdf", to: "/b.pdf" });
    expect(status("/b.pdf")).toBe("pending");
    release();
    expect(await settled("/b.pdf")).toBe("indexed");
    expect(chunks("/b.pdf").length).toBeGreaterThan(0);
    expect(chunks("/b.pdf").every((c) => c.page !== null)).toBe(true);
    expect(chunks("/a.pdf")).toEqual([]);
  }, 20_000);

  for (const name of ["a.md", "a.pdf"]) {
    test(`${name}: an embedded file keeps its chunks and is not embedded again`, async () => {
      const { ctx, release, requests, settled, status, chunks } = setup();
      release();
      const bytes = name.endsWith(".pdf")
        ? new Uint8Array(await Bun.file(PDF).arrayBuffer())
        : new TextEncoder().encode("hello world");
      await writeRaw(ctx, { path: `/${name}`, bytes });
      expect(await settled(`/${name}`)).toBe("indexed");
      const before = chunks(`/${name}`).map((c) => c.id);
      expect(before.length).toBeGreaterThan(0);
      expect(requests).toHaveLength(1);

      await mv(ctx, { from: `/${name}`, to: `/moved-${name}` });
      await Bun.sleep(100);
      expect(status(`/moved-${name}`)).toBe("indexed");
      expect(chunks(`/moved-${name}`).map((c) => c.id)).toEqual(before);
      expect(requests).toHaveLength(1);
    }, 20_000);
  }

  test("plain text stored as .pdf keeps its search text when it moves", async () => {
    const { ctx, release, settled, chunks } = setup();
    const text = (path: string) => indexedContent(ctx.db, { path, driveId: ctx.driveId });
    await write(ctx, { path: "/a.pdf", content: "not a real pdf" });
    await mv(ctx, { from: "/a.pdf", to: "/b.pdf" });
    expect(text("/b.pdf")).toBe("not a real pdf");
    release();
    expect(await settled("/b.pdf")).toBe("indexed");
    expect(chunks("/b.pdf").map((c) => c.content)).toEqual(["not a real pdf"]);

    // Without a provider every new file stays "pending", and a move has no embedding to catch up on.
    ctx.embeddingProvider = undefined;
    await write(ctx, { path: "/c.pdf", content: "still not a pdf" });
    await mv(ctx, { from: "/c.pdf", to: "/d.pdf" });
    expect(text("/d.pdf")).toBe("still not a pdf");
  }, 20_000);

  test("an embedding that finishes during the move is kept, not repeated", async () => {
    const { ctx, s3, release, requests, settled, status, chunks } = setup();
    await write(ctx, { path: "/a.md", content: "hello world" });
    // The source's job ends while mv waits for storage to delete the source.
    const deleteObject = s3.deleteObject.bind(s3);
    s3.deleteObject = async (key: string) => {
      release();
      expect(await settled("/a.md")).toBe("indexed");
      return deleteObject(key);
    };
    await mv(ctx, { from: "/a.md", to: "/b.md" });
    await Bun.sleep(100);
    expect(status("/b.md")).toBe("indexed");
    expect(chunks("/b.md")).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });
});
