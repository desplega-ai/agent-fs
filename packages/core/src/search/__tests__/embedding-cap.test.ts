import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { DB } from "../../db/index.js";
import { createTestContext, rawDb } from "../../test-utils.js";
import { write, writeRaw } from "../../ops/write.js";
import { reindex } from "../../ops/reindex.js";
import { stat } from "../../ops/stat.js";
import { MAX_EMBED_CHARS, indexFileEmbeddings, readCurrentVersion } from "../pipeline.js";
import { MAX_BYTES_KEY, prepareEmbeddingMigration, runPendingEmbeddings } from "../embedding-migration.js";
import { runPendingImageEmbeddings } from "../image-embedding.js";
import type { EmbeddingProvider } from "../embeddings/provider.js";

const status = async (db: DB, path: string) =>
  (await rawDb(db).prepare("SELECT embedding_status AS status FROM files WHERE path = ?").get(path) as { status: string | null }).status;
const provider: EmbeddingProvider = {
  name: "fake",
  dimensions: 768,
  async embedQuery() { return [1, ...new Array(767).fill(0)]; },
  async embedDocuments(texts) { return texts.map(() => [1, ...new Array(767).fill(0)]); },
};
const options = { cpuShare: 1 };
const pdf = async (name: string) => new Uint8Array(await Bun.file(new URL(`fixtures/${name}.pdf`, import.meta.url)).arrayBuffer());

let savedCap: string | undefined;
beforeEach(() => {
  savedCap = process.env.AGENT_FS_EMBEDDING_MAX_BYTES;
  process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "";
});
afterEach(() => {
  if (savedCap === undefined) delete process.env.AGENT_FS_EMBEDDING_MAX_BYTES;
  else process.env.AGENT_FS_EMBEDDING_MAX_BYTES = savedCap;
});

async function embed(db: DB, driveId: string, path: string, content: string, pageStarts?: number[]) {
  return indexFileEmbeddings(db, provider, {
    path, driveId, content, pageStarts,
    version: await readCurrentVersion(db, { path, driveId }) ?? null,
  });
}

async function waitForStatus(db: DB, path: string, expected: string) {
  for (let i = 0; i < 500 && await status(db, path) !== expected; i++) await Bun.sleep(2);
  expect(await status(db, path)).toBe(expected);
}

describe("embedding byte cap", () => {
  // Markdown, not .html: an HTML page is indexed as its extracted text, which has no payload to strip.
  test.each(["write", "migration", "reindex"])("%s embeds stripped markup under the cap and keeps full FTS", async (mode) => {
    const { ctx, db, driveId, s3 } = await createTestContext();
    const path = "/infographic.md";
    const before = `<p>${"searchable caption ".repeat(50)}</p><img src="data:image/png;base64,`;
    const after = '"><p>terminalword</p>';
    const payload = "Ab09+/".repeat(3500);
    const content = before + payload + after;
    const stripped = before + "[omitted]" + after;
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "2000";
    expect(payload.length / content.length).toBeGreaterThan(0.95);
    expect(Buffer.byteLength(content)).toBeGreaterThan(2000);
    expect(Buffer.byteLength(stripped)).toBeLessThan(2000);
    const calls = spyOn(provider, "embedDocuments");
    try {
      if (mode === "write") ctx.embeddingProvider = provider;
      await write(ctx, { path, content });
      if (mode === "migration") {
        await prepareEmbeddingMigration(db, provider);
        expect(await runPendingEmbeddings(db, s3, provider, options))
          .toEqual({ indexed: 1, skipped: 0, failed: 0, superseded: 0 });
      } else if (mode === "reindex") {
        ctx.embeddingProvider = provider;
        expect(await reindex(ctx, {})).toEqual({ reindexed: 1, skipped: 0, failed: 0 });
      }
      await waitForStatus(db, path, "indexed");
      expect(calls).toHaveBeenCalledTimes(1);
      expect(calls.mock.calls[0][0].join("")).toBe(stripped);
      expect(await db.search.documentContent({ path, driveId })).toBe(content);
      expect((await db.search.keywordSearch({ pattern: "terminalword", driveId })).map((hit) => hit.path)).toEqual([path]);
    } finally {
      calls.mockRestore();
    }
  });

  test("the character limit applies after stripping", async () => {
    const { ctx, db, driveId } = await createTestContext();
    const path = "/large.html";
    const content = `<img src="data:image/png;base64,${"A".repeat(MAX_EMBED_CHARS)}">caption`;
    await write(ctx, { path, content });
    const calls = spyOn(provider, "embedDocuments");
    try {
      expect(await embed(db, driveId, path, content)).toBe("indexed");
      expect(calls.mock.calls[0][0]).toEqual(['<img src="data:image/png;base64,[omitted]">caption']);
    } finally {
      calls.mockRestore();
    }
  });

  test("cap changes can overcount legacy FTS bytes but the pipeline applies the stripped cap", async () => {
    const { ctx, db, s3, driveId } = await createTestContext();
    await prepareEmbeddingMigration(db, provider);
    const path = "/legacy.md";
    const content = `<img src="data:image/png;base64,${"A".repeat(2000)}">caption`;
    await write(ctx, { path, content });
    await rawDb(db).prepare("UPDATE files SET embedding_status = NULL WHERE path = ?").run(path);
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "100";
    expect(await prepareEmbeddingMigration(db, provider)).toBe(true);
    expect(await status(db, path)).toBe("pending");
    expect(await runPendingEmbeddings(db, s3, provider, options))
      .toEqual({ indexed: 1, skipped: 0, failed: 0, superseded: 0 });
    expect(await status(db, path)).toBe("indexed");
    expect(await db.search.documentContent({ path, driveId })).toBe(content);
    expect(await prepareEmbeddingMigration(db, provider)).toBe(false);
  });

  test("a write keeps full FTS text, removes old text vectors and ends skipped", async () => {
    const { ctx, db, driveId } = await createTestContext();
    const path = "/text.md";
    await write(ctx, { path, content: "old" });
    await embed(db, driveId, path, "old");
    expect(await rawDb(db).prepare("SELECT count(*) AS n FROM chunk_vectors").get()).toEqual({ n: 1 });
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "4";
    const calls = spyOn(provider, "embedDocuments");
    try {
      ctx.embeddingProvider = provider;
      const content = "ééé terminalword";
      await write(ctx, { path, content });
      await waitForStatus(db, path, "skipped");
      expect(await db.search.documentContent({ path, driveId })).toBe(content);
      expect((await db.search.keywordSearch({ pattern: "terminalword", driveId })).map((match) => match.path)).toEqual([path]);
      expect(await rawDb(db).prepare("SELECT count(*) AS n FROM content_chunks").get()).toEqual({ n: 0 });
      expect(await rawDb(db).prepare("SELECT count(*) AS n FROM chunk_vectors").get()).toEqual({ n: 0 });
      expect(calls).not.toHaveBeenCalled();
      expect((await stat(ctx, { path })).embeddingStatus).toBe("skipped");
    } finally {
      calls.mockRestore();
    }
  });

  test("the cap counts UTF-8 bytes and includes its exact boundary", async () => {
    const { ctx, db, driveId } = await createTestContext();
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "4";
    for (const [path, content, expected] of [
      ["/equal.md", "éé", "indexed"],
      ["/over.md", "ééa", "skipped"],
    ] as const) {
      await write(ctx, { path, content });
      expect(await embed(db, driveId, path, content)).toBe(expected);
      expect(await status(db, path)).toBe(expected);
    }
  });

  test.each(["", "invalid", "0"])("cap %s preserves uncapped embedding", async (cap) => {
    const { ctx, db, driveId } = await createTestContext();
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = cap;
    await write(ctx, { path: "/text.md", content: "ééa" });
    expect(await embed(db, driveId, "/text.md", "ééa")).toBe("indexed");
    expect(await status(db, "/text.md")).toBe("indexed");
    expect(await rawDb(db).prepare("SELECT count(*) AS n FROM chunk_vectors").get()).toEqual({ n: 1 });
  });

  test("a stale version cannot replace FTS or mark the newer file skipped", async () => {
    const { ctx, db, driveId } = await createTestContext();
    const path = "/text.md";
    await write(ctx, { path, content: "old text" });
    const version = await readCurrentVersion(db, { path, driveId }) ?? null;
    await write(ctx, { path, content: "new" });
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "4";
    expect(await indexFileEmbeddings(db, provider, {
      path, driveId, version, content: "old text", refreshFts: true,
    })).toBe("superseded");
    expect(await status(db, path)).not.toBe("skipped");
    expect(await db.search.documentContent({ path, driveId })).toBe("new");
  });

  test("migration counts capped text as skipped and reindex leaves terminal files alone", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await write(ctx, { path: "/large.md", content: "large text" });
    await write(ctx, { path: "/small.md", content: "small" });
    await write(ctx, { path: "/blank.md", content: "      " });
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "5";
    expect(await runPendingEmbeddings(db, s3, provider, options)).toEqual({ indexed: 1, skipped: 2, failed: 0, superseded: 0 });
    expect(await status(db, "/blank.md")).toBe("skipped");
    const reads = spyOn(s3, "getObject");
    try {
      ctx.embeddingProvider = provider;
      expect(await reindex(ctx, {})).toEqual({ reindexed: 0, skipped: 0, failed: 0 });
      expect(reads).not.toHaveBeenCalled();
      expect(await prepareEmbeddingMigration(db, provider)).toBe(true);
      await runPendingEmbeddings(db, s3, provider, options);
      expect(await prepareEmbeddingMigration(db, provider)).toBe(false);
      expect(await status(db, "/large.md")).toBe("skipped");
    } finally {
      reads.mockRestore();
    }
  });

  test("2.1M characters end skipped without a byte cap", async () => {
    const { ctx, db, driveId } = await createTestContext();
    const path = "/huge.md";
    const content = "word ".repeat(420_000);
    await write(ctx, { path, content });
    const calls = spyOn(provider, "embedDocuments");
    try {
      expect(await embed(db, driveId, path, content)).toBe("skipped");
      expect(await status(db, path)).toBe("skipped");
      expect(await db.search.documentContent({ path, driveId })).toBe(content);
      expect(await rawDb(db).prepare("SELECT count(*) AS n FROM content_chunks").get()).toEqual({ n: 0 });
      expect(calls).not.toHaveBeenCalled();
    } finally {
      calls.mockRestore();
    }
  });

  test("a cap requeues legacy NULL text only when its FTS bytes exceed the cap", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, provider);
    await write(ctx, { path: "/huge.md", content: "word ".repeat(420_000) });
    await write(ctx, { path: "/small.md", content: "éé" });
    await write(ctx, { path: "/utf8.md", content: "ééa" });
    await writeRaw(ctx, { path: "/binary.bin", bytes: new Uint8Array(20) });
    await rawDb(db).exec("UPDATE files SET embedding_status = NULL");
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "4";
    expect(await prepareEmbeddingMigration(db, provider)).toBe(true);
    expect(await status(db, "/huge.md")).toBe("pending");
    expect(await status(db, "/utf8.md")).toBe("pending");
    expect(await status(db, "/small.md")).toBeNull();
    expect(await status(db, "/binary.bin")).toBeNull();
    expect(await runPendingEmbeddings(db, s3, provider, options)).toEqual({ indexed: 0, skipped: 2, failed: 0, superseded: 0 });
    expect(await status(db, "/huge.md")).toBe("skipped");
    expect(await status(db, "/utf8.md")).toBe("skipped");
    expect(await prepareEmbeddingMigration(db, provider)).toBe(false);
  });

  test("reindex counts newly capped text and blank text as skipped", async () => {
    const { ctx, db } = await createTestContext();
    await write(ctx, { path: "/large.md", content: "large text" });
    await write(ctx, { path: "/blank.md", content: " " });
    await write(ctx, { path: "/small.md", content: "small" });
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "5";
    ctx.embeddingProvider = provider;
    expect(await reindex(ctx, {})).toEqual({ reindexed: 1, skipped: 2, failed: 0 });
    expect(await status(db, "/large.md")).toBe("skipped");
    expect(await status(db, "/blank.md")).toBeNull();
  });

  test("PDF extraction controls the cap while PDF pages and images still embed", async () => {
    const { ctx, db, s3, driveId } = await createTestContext();
    const multimodal: EmbeddingProvider = {
      ...provider,
      supportsMime: () => true,
      async embedParts(parts) { return parts.map(() => [1, ...new Array(767).fill(0)]); },
    };
    await prepareEmbeddingMigration(db, provider);
    await writeRaw(ctx, { path: "/report.pdf", bytes: await pdf("text") });
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "100";
    const calls = spyOn(provider, "embedDocuments");
    try {
      expect(await runPendingEmbeddings(db, s3, provider, options)).toEqual({ indexed: 0, skipped: 1, failed: 0, superseded: 0 });
      expect(await status(db, "/report.pdf")).toBe("skipped");
      expect(await db.search.documentContent({ path: "/report.pdf", driveId })).toContain("basalt lighthouse maintenance log");
      expect(calls).not.toHaveBeenCalled();
      await rawDb(db).prepare("UPDATE files SET image_embedding_status = 'pending'").run();
      await runPendingImageEmbeddings(db, s3, multimodal, options);
      expect(await rawDb(db).prepare("SELECT kind, count(*) AS n FROM content_chunks GROUP BY kind").all()).toEqual([{ kind: "image", n: 2 }]);
      expect(await embed(db, driveId, "/report.pdf", "x".repeat(101), [0])).toBe("skipped");
      expect(await rawDb(db).prepare("SELECT count(*) AS n FROM chunk_vectors").get()).toEqual({ n: 2 });
      expect(await status(db, "/report.pdf")).toBe("skipped");
      await writeRaw(ctx, { path: "/blank.pdf", bytes: await pdf("image-only") });
      expect(await runPendingEmbeddings(db, s3, provider, options)).toEqual({ indexed: 1, skipped: 0, failed: 0, superseded: 0 });
      expect(await status(db, "/blank.pdf")).toBe("indexed");
      await writeRaw(ctx, { path: "/picture.png", bytes: new Uint8Array([137, 80, 78, 71, 0, 255]) });
      await rawDb(db).prepare("UPDATE files SET image_embedding_status = 'pending' WHERE path = '/picture.png'").run();
      await runPendingImageEmbeddings(db, s3, multimodal, options);
      expect(await rawDb(db).prepare("SELECT image_embedding_status AS status FROM files WHERE path = '/picture.png'").get()).toEqual({ status: "indexed" });
    } finally {
      calls.mockRestore();
    }
  });

  test("cap transitions requeue skipped and newly oversized indexed text once", async () => {
    const { ctx, db, driveId, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, provider);
    for (const [path, content] of [["/small.md", "éé"], ["/large.md", "ééé"], ["/skipped.md", "abc"]]) {
      await write(ctx, { path, content });
      await embed(db, driveId, path, content);
    }
    await rawDb(db).prepare("UPDATE files SET embedding_status = 'skipped' WHERE path = '/skipped.md'").run();
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "4";
    expect(await prepareEmbeddingMigration(db, provider)).toBe(true);
    expect(await status(db, "/small.md")).toBe("indexed");
    expect(await status(db, "/large.md")).toBe("pending");
    expect(await status(db, "/skipped.md")).toBe("pending");
    await runPendingEmbeddings(db, s3, provider, options);
    expect(await status(db, "/large.md")).toBe("skipped");
    expect(await prepareEmbeddingMigration(db, provider)).toBe(false);
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "8";
    expect(await prepareEmbeddingMigration(db, provider)).toBe(true);
    expect(await status(db, "/small.md")).toBe("indexed");
    await runPendingEmbeddings(db, s3, provider, options);
    expect(await status(db, "/large.md")).toBe("indexed");
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "3";
    expect(await prepareEmbeddingMigration(db, provider)).toBe(true);
    await runPendingEmbeddings(db, s3, provider, options);
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "";
    expect(await prepareEmbeddingMigration(db, provider)).toBe(true);
    await runPendingEmbeddings(db, s3, provider, options);
    expect(await status(db, "/small.md")).toBe("indexed");
    expect(await status(db, "/large.md")).toBe("indexed");
    expect(await rawDb(db).prepare("SELECT value FROM meta WHERE key = ?").get(MAX_BYTES_KEY)).toEqual({ value: "" });
    expect(await prepareEmbeddingMigration(db, provider)).toBe(false);
  });

  test("boot uses extracted PDF bytes and leaves deleted files alone", async () => {
    const { ctx, db, driveId } = await createTestContext();
    await prepareEmbeddingMigration(db, provider);
    for (const path of ["/large.pdf", "/small.pdf", "/deleted.md"]) {
      await write(ctx, { path, content: "content" });
      await rawDb(db).prepare("UPDATE files SET embedding_status = 'indexed', size = 1000 WHERE path = ?").run(path);
    }
    await db.search.putDocument({ path: "/large.pdf", driveId, content: "ééé" });
    await db.search.putDocument({ path: "/small.pdf", driveId, content: "éé" });
    await rawDb(db).prepare("UPDATE files SET embedding_status = 'skipped', is_deleted = 1 WHERE path = '/deleted.md'").run();
    await write(ctx, { path: "/legacy.md", content: "legacy text" });
    await rawDb(db).prepare("UPDATE files SET embedding_status = 'indexed' WHERE path = '/legacy.md'").run();
    await rawDb(db).prepare("DELETE FROM files_fts_docs WHERE path = '/legacy.md'").run();
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = "4";
    expect(await prepareEmbeddingMigration(db, provider)).toBe(true);
    expect(await status(db, "/legacy.md")).toBe("pending");
    expect(await status(db, "/large.pdf")).toBe("pending");
    expect(await status(db, "/small.pdf")).toBe("indexed");
    expect(await status(db, "/deleted.md")).toBe("skipped");
  });
});
