import { describe, expect, spyOn, test } from "bun:test";
import type { SQLQueryBindings } from "bun:sqlite";
import { and, eq, ne } from "drizzle-orm";
import { schema, type DB } from "../../db/index.js";
import { write, writeRaw } from "../../ops/write.js";
import { rm } from "../../ops/rm.js";
import { mv } from "../../ops/mv.js";
import { reindex } from "../../ops/reindex.js";
import { cp } from "../../ops/cp.js";
import { revert } from "../../ops/revert.js";
import { edit } from "../../ops/edit.js";
import { append } from "../../ops/append.js";
import { createTestContext, onPostgres, rawDb, recordQueries, storedVectors } from "../../test-utils.js";
import { EmbeddingInitializationError, type EmbeddingProvider } from "../embeddings/provider.js";
import { prepareEmbeddingMigration, runEmbeddingMigration, runPendingEmbeddings } from "../embedding-migration.js";
import { imageEligible, prepareImageEmbeddings, runPendingImageEmbeddings, scheduleImageEmbeddings } from "../image-embedding.js";
import { MAX_EMBED_CHARS, indexFileEmbeddings, readCurrentVersion } from "../pipeline.js";

const IMAGE = new Uint8Array([137, 80, 78, 71, 0, 255]);
const VECTOR = Array.from({ length: 768 }, (_, i) => i === 0 ? 3 : i === 1 ? 4 : 0);
const PROVIDER = {
  name: "fake-images",
  dimensions: 768,
  supportsMime: (mime: string) => mime === "image/png",
  async embedQuery() { return VECTOR; },
  async embedDocuments(texts, _opts: { title: string }) { return texts.map(() => VECTOR); },
  async embedParts(parts) { return parts.map(() => VECTOR); },
} satisfies EmbeddingProvider;
const OPTIONS = { cpuShare: 1, log: () => {} };
async function status(db: DB, path: string): Promise<string | null> {
  return (await rawDb(db).prepare("SELECT image_embedding_status AS status FROM files WHERE path = ?").get(path) as { status: string | null }).status;
}
async function chunks(db: DB, path: string, kind = "image") {
  return (await rawDb(db).prepare("SELECT id, kind, page, content FROM content_chunks WHERE file_path = ? AND kind = ? ORDER BY chunk_index").all(path, kind)) as {
    id: number; kind: string; page: number | null; content: string;
  }[];
}
async function pending(db: DB, path: string): Promise<void> {
  await rawDb(db).prepare("UPDATE files SET image_embedding_status = 'pending' WHERE path = ?").run(path);
}
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function pdfBytes(name = "text.pdf"): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).arrayBuffer());
}

// These fake vectors exercise index ownership without loading a model.
describe("image embedding job", () => {
  test("a binary write queues one normalized image chunk", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    const gate = signal();
    const started = signal();
    ctx.embeddingProvider = {
      ...PROVIDER,
      async embedParts(parts) {
        started.resolve();
        await gate.promise;
        return PROVIDER.embedParts(parts);
      },
    };
    await writeRaw(ctx, { path: "/picture.png", bytes: IMAGE });
    await started.promise;
    const queuedStatus = await status(db, "/picture.png");
    gate.resolve();
    await scheduleImageEmbeddings(db, s3, ctx.embeddingProvider, OPTIONS);
    expect(queuedStatus).toBe("pending");
    expect(await status(db, "/picture.png")).toBe("indexed");
    expect((await chunks(db, "/picture.png")).map(({ kind, page, content }) => ({ kind, page, content })))
      .toEqual([{ kind: "image", page: null, content: "" }]);
    const [stored] = await storedVectors(db);
    expect(Math.hypot(...stored)).toBeCloseTo(1, 5);
  });

  test("an overwrite prevents an old image job from committing", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/picture.png", bytes: IMAGE });
    await pending(db, "/picture.png");
    const gate = signal();
    const started = signal();
    const provider: EmbeddingProvider = {
      ...PROVIDER,
      async embedParts(parts) { started.resolve(); await gate.promise; return PROVIDER.embedParts(parts); },
    };
    const run = runPendingImageEmbeddings(db, s3, provider, OPTIONS);
    await started.promise;
    await writeRaw(ctx, { path: "/picture.png", bytes: new Uint8Array([0, 255, 1]) });
    gate.resolve();
    await run;
    expect(await chunks(db, "/picture.png")).toHaveLength(0);
    expect(await status(db, "/picture.png")).toBeNull();
    await pending(db, "/picture.png");
    await runPendingImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    expect(await status(db, "/picture.png")).toBe("indexed");
  });

  test("move replaces target chunks and carries the image status, then rm removes both kinds", async () => {
    const { ctx, db, s3, driveId } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    for (const path of ["/source.png", "/target.png"]) {
      await writeRaw(ctx, { path, bytes: IMAGE });
      await pending(db, path);
    }
    await runPendingImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    const sourceId = (await chunks(db, "/source.png"))[0].id;
    const targetId = (await chunks(db, "/target.png"))[0].id;
    ctx.embeddingProvider = PROVIDER;
    await mv(ctx, { from: "/source.png", to: "/target.png" });
    expect(await chunks(db, "/source.png")).toHaveLength(0);
    expect((await chunks(db, "/target.png")).map((chunk) => chunk.id)).toEqual([sourceId]);
    expect(await status(db, "/target.png")).toBe("indexed");
    expect(await rawDb(db).prepare("SELECT chunk_id FROM chunk_vectors WHERE chunk_id = ?").get(targetId)).toBeNull();
    await indexFileEmbeddings(db, PROVIDER, {
      path: "/target.png", driveId, content: "caption text",
      version: await readCurrentVersion(db, { path: "/target.png", driveId }) ?? null,
    });
    await rm(ctx, { path: "/target.png" });
    expect(await chunks(db, "/target.png")).toHaveLength(0);
    expect(await chunks(db, "/target.png", "text")).toHaveLength(0);
    expect(await rawDb(db).prepare("SELECT count(*) AS n FROM chunk_vectors").get()).toEqual({ n: 0 });
  });

  test("move carries a pending image and schedules its new path", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/source.png", bytes: IMAGE });
    await pending(db, "/source.png");
    const started = signal();
    const gate = signal();
    ctx.embeddingProvider = {
      ...PROVIDER,
      async embedParts(parts) { started.resolve(); await gate.promise; return PROVIDER.embedParts(parts); },
    };
    await mv(ctx, { from: "/source.png", to: "/moved.png" });
    await started.promise;
    const queuedStatus = await status(db, "/moved.png");
    gate.resolve();
    await scheduleImageEmbeddings(db, s3, ctx.embeddingProvider, OPTIONS);
    expect(queuedStatus).toBe("pending");
    expect(await status(db, "/moved.png")).toBe("indexed");
    expect(await chunks(db, "/source.png")).toHaveLength(0);
    expect(await chunks(db, "/moved.png")).toHaveLength(1);
  });

  test.each([true, false])("move preserves PDF text and follows image capability %s", async (imagesSupported) => {
    const { ctx, db, s3, driveId } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/source.pdf", bytes: await pdfBytes() });
    await indexFileEmbeddings(db, PROVIDER, {
      path: "/source.pdf", driveId, content: "PDF caption", pageStarts: [0],
      version: await readCurrentVersion(db, { path: "/source.pdf", driveId }) ?? null,
    });
    await pending(db, "/source.pdf");
    await runPendingImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    const text = await chunks(db, "/source.pdf", "text");
    const images = await chunks(db, "/source.pdf");
    const { supportsMime, embedParts, ...textOnly } = PROVIDER;
    ctx.embeddingProvider = imagesSupported ? PROVIDER : textOnly;
    // Preserve the PDF MIME type even when the destination extension changes.
    await mv(ctx, { from: "/source.pdf", to: "/moved.txt" });
    expect(await chunks(db, "/moved.txt", "text")).toEqual(text);
    expect(await chunks(db, "/moved.txt")).toEqual(imagesSupported ? images : []);
    expect(await status(db, "/moved.txt")).toBe(imagesSupported ? "indexed" : null);
    expect(await chunks(db, "/source.pdf", "text")).toHaveLength(0);
    expect(await chunks(db, "/source.pdf")).toHaveLength(0);
    expect(await rawDb(db).prepare("SELECT content FROM files_fts_docs WHERE path = '/moved.txt'").get()).not.toBeNull();
  });

  test("reindex preserves an indexed image and retries a failed image", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/picture.png", bytes: IMAGE });
    await pending(db, "/picture.png");
    await runPendingImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    const before = await chunks(db, "/picture.png");
    ctx.embeddingProvider = PROVIDER;
    await reindex(ctx, {});
    expect(await chunks(db, "/picture.png")).toEqual(before);
    expect(await status(db, "/picture.png")).toBe("indexed");
    await rawDb(db).prepare("UPDATE files SET image_embedding_status = 'failed' WHERE path = '/picture.png'").run();
    await reindex(ctx, {});
    await scheduleImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    expect(await status(db, "/picture.png")).toBe("indexed");
    expect(await chunks(db, "/picture.png")).toHaveLength(1);
  });

  test("a format change clears image vectors and permits a new boot backfill", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/picture.png", bytes: IMAGE });
    await pending(db, "/picture.png");
    await runPendingImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    expect(await prepareEmbeddingMigration(db, { ...PROVIDER, name: "new-model" })).toBe(false);
    expect(await chunks(db, "/picture.png")).toHaveLength(0);
    expect(await rawDb(db).prepare("SELECT count(*) AS n FROM chunk_vectors").get()).toEqual({ n: 0 });
    expect(await status(db, "/picture.png")).toBeNull();
    await prepareEmbeddingMigration(db, PROVIDER);
    await prepareImageEmbeddings(db, PROVIDER);
    expect(await status(db, "/picture.png")).toBe("pending");
  });

  test("a boot reads only the files that wait, and finds the ones that arrived since the last boot", async () => {
    const { db, driveId, userId } = await createTestContext();
    const { files } = schema;
    type Row = typeof files.$inferInsert;
    const insert = (...rows: Partial<Row>[]) => db.insert(files)
      .values(rows.map((row) => ({ driveId, size: 1, author: userId, createdAt: new Date(1), modifiedAt: new Date(1), embeddingStatus: null, ...row }) as Row)).run();
    await insert(
      { path: "/done.md", contentType: "text/markdown", embeddingStatus: "indexed" },
      { path: "/done.pdf", contentType: "application/pdf", embeddingStatus: "indexed", imageEmbeddingStatus: "indexed" }
    );
    const boot = async () => [await prepareEmbeddingMigration(db, PROVIDER), await prepareImageEmbeddings(db, PROVIDER)];
    await boot();
    await db.update(files).set({ embeddingStatus: "indexed" }).run();
    await db.update(files).set({ imageEmbeddingStatus: "indexed" }).where(eq(files.path, "/done.pdf")).run();

    const recorded = recordQueries(db);
    expect(await boot()).toEqual([false, false]);
    const queries = recorded.filter(({ sql }) => /\b(from|update) "?files\b/i.test(sql));
    expect(queries.length).toBeGreaterThan(3);
    if (!onPostgres) {
      const plans = queries.flatMap(({ sql, params }) => {
        using explain = db.$client.prepare(`EXPLAIN QUERY PLAN ${sql}`);
        return (explain.all(...(params as SQLQueryBindings[])) as { detail: string }[]).map((row) => row.detail);
      });
      expect(plans.filter((detail) => /^SCAN files(?! USING COVERING INDEX idx_files_\w+_(pending|unqueued)$)/.test(detail))).toEqual([]);
    }

    await insert(
      { path: "/new.md", contentType: "text/markdown", embeddingStatus: "pending" },
      { path: "/new.pdf", contentType: "application/pdf" },
      { path: "/new.png", contentType: "image/png" },
      { path: "/new.svg", contentType: "image/svg+xml" },
      { path: "/deleted.pdf", contentType: "application/pdf", isDeleted: true },
      { path: "/deleted.png", contentType: "image/png", isDeleted: true, embeddingStatus: "pending" }
    );
    expect(await boot()).toEqual([true, true]);
    expect(await db.select({ path: files.path }).from(files)
      .where(and(eq(files.embeddingStatus, "pending"), eq(files.isDeleted, false))).orderBy(files.path).all())
      .toEqual([{ path: "/new.md" }, { path: "/new.pdf" }]);
    // The test process can or cannot draw PDF pages. That decides only /new.pdf.
    expect(await db.select({ path: files.path }).from(files)
      .where(and(eq(files.imageEmbeddingStatus, "pending"), ne(files.path, "/new.pdf"))).all())
      .toEqual([{ path: "/new.png" }]);
  });

  test("PDF text and image reruns replace only their own chunks", async () => {
    const { ctx, db, s3, driveId } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    const path = "/report.pdf";
    await writeRaw(ctx, { path, bytes: await pdfBytes() });
    await pending(db, path);
    await runPendingImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    expect((await chunks(db, path)).map((chunk) => chunk.page)).toEqual([1, 2]);
    const images = await chunks(db, path);
    await rawDb(db).prepare("UPDATE files SET embedding_status = 'pending' WHERE path = ?").run(path);
    await runPendingEmbeddings(db, s3, PROVIDER, OPTIONS);
    expect(await chunks(db, path)).toEqual(images);
    const text = await chunks(db, path, "text");
    expect(text.length).toBeGreaterThan(0);
    await pending(db, path);
    await runPendingImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    expect(await chunks(db, path, "text")).toEqual(text);
    expect(await chunks(db, path)).toHaveLength(2);

    await indexFileEmbeddings(db, PROVIDER, {
      path, driveId, content: "x".repeat(MAX_EMBED_CHARS + 1), pageStarts: [0],
      version: await readCurrentVersion(db, { path, driveId }) ?? null,
    });
    expect(await chunks(db, path, "text")).toHaveLength(0);
    expect((await chunks(db, path)).map((chunk) => chunk.page)).toEqual([1, 2]);
    expect(await status(db, path)).toBe("indexed");
    expect(await rawDb(db).prepare("SELECT embedding_status FROM files WHERE path = ?").get(path)).toEqual({ embedding_status: "skipped" });
  });

  test("text-only providers skip image work without image methods", async () => {
    const { ctx, db, s3 } = await createTestContext();
    const { supportsMime, embedParts, ...textOnly } = PROVIDER;
    ctx.embeddingProvider = textOnly;
    await writeRaw(ctx, { path: "/picture.png", bytes: IMAGE });
    await writeRaw(ctx, { path: "/report.pdf", bytes: await pdfBytes("image-only.pdf") });
    await prepareEmbeddingMigration(db, textOnly);
    await prepareImageEmbeddings(db, textOnly);
    await runPendingImageEmbeddings(db, s3, textOnly, OPTIONS);
    expect(await status(db, "/picture.png")).toBeNull();
    expect(await status(db, "/report.pdf")).toBeNull();
  });

  test("eligibility follows provider MIME support and PDF capability", () => {
    expect(imageEligible(PROVIDER, "image/png", false, "drive")).toBe(true);
    expect(imageEligible(PROVIDER, "image/jpeg", true, "drive")).toBe(false);
    expect(imageEligible(PROVIDER, "application/pdf", false, "drive")).toBe(false);
    expect(imageEligible(PROVIDER, "application/pdf", true, "drive")).toBe(true);
    expect(imageEligible(null, "image/png", true, "drive")).toBe(false);
  });

  test("boot marks only the interrupted file failed before it queues new files", async () => {
    const { ctx, db, driveId } = await createTestContext();
    await writeRaw(ctx, { path: "/poison.png", bytes: IMAGE });
    await writeRaw(ctx, { path: "/healthy.png", bytes: IMAGE });
    await prepareEmbeddingMigration(db, PROVIDER);
    const version = await readCurrentVersion(db, { path: "/poison.png", driveId });
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('image_job_current', ?)")
      .run(JSON.stringify({ driveId, path: "/poison.png", version }));
    await prepareImageEmbeddings(db, PROVIDER);
    expect(await status(db, "/poison.png")).toBe("failed");
    expect(await status(db, "/healthy.png")).toBe("pending");
    expect(await rawDb(db).prepare("SELECT value FROM meta WHERE key = 'image_job_current'").get()).toBeNull();
  });

  test("boot ignores an interrupted version after a newer write", async () => {
    const { ctx, db, driveId } = await createTestContext();
    const path = "/picture.png";
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path, bytes: IMAGE });
    const version = await readCurrentVersion(db, { path, driveId });
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('image_job_current', ?)")
      .run(JSON.stringify({ driveId, path, version }));
    await writeRaw(ctx, { path, bytes: new Uint8Array([0, 255, 3]) });
    await prepareImageEmbeddings(db, PROVIDER);
    expect(await status(db, path)).toBe("pending");
  });

  test("the job paces each image part with CPU time", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/picture.png", bytes: IMAGE });
    await pending(db, "/picture.png");
    let cpu = 0;
    const pauses: number[] = [];
    await runPendingImageEmbeddings(db, s3, PROVIDER, {
      cpuShare: 0.25,
      cpuMs: () => cpu += 4,
      sleep: async (ms) => { pauses.push(ms); },
    });
    expect(pauses).toEqual([12]);
    expect(await status(db, "/picture.png")).toBe("indexed");
  });

  test("a provider initialization error leaves all files pending", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    for (const path of ["/first.png", "/second.png"]) {
      await writeRaw(ctx, { path, bytes: IMAGE });
      await pending(db, path);
    }
    let calls = 0;
    const failing: EmbeddingProvider = {
      ...PROVIDER,
      async embedParts() { calls++; throw new EmbeddingInitializationError("Vision download failed"); },
    };
    await expect(runPendingImageEmbeddings(db, s3, failing, OPTIONS)).rejects.toBeInstanceOf(EmbeddingInitializationError);
    expect(calls).toBe(1);
    expect(await status(db, "/first.png")).toBe("pending");
    expect(await status(db, "/second.png")).toBe("pending");
    expect(await rawDb(db).prepare("SELECT value FROM meta WHERE key = 'image_job_current'").get()).toBeNull();
  });

  test("copy and revert queue fresh image embeddings", async () => {
    const { ctx, db, s3 } = await createTestContext({ versioningEnabled: true });
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/picture.png", bytes: IMAGE });
    await writeRaw(ctx, { path: "/picture.png", bytes: new Uint8Array([0, 255, 2]) });
    let calls = 0;
    ctx.embeddingProvider = {
      ...PROVIDER,
      async embedParts(parts) { calls++; return PROVIDER.embedParts(parts); },
    };
    await cp(ctx, { from: "/picture.png", to: "/copy.png" });
    await scheduleImageEmbeddings(db, s3, ctx.embeddingProvider, OPTIONS);
    expect(await status(db, "/copy.png")).toBe("indexed");
    expect(await chunks(db, "/copy.png")).toHaveLength(1);
    await revert(ctx, { path: "/picture.png", version: 1 });
    await scheduleImageEmbeddings(db, s3, ctx.embeddingProvider, OPTIONS);
    expect(await status(db, "/picture.png")).toBe("indexed");
    expect(await chunks(db, "/picture.png")).toHaveLength(1);
    expect(calls).toBe(2);
  });

  test.each(["write", "edit", "append"])("%s clears stale images from a text file", async (operation) => {
    const { ctx, db, driveId } = await createTestContext();
    const path = "/note.txt";
    await write(ctx, { path, content: "old text" });
    const chunk = await rawDb(db).prepare(
      "INSERT INTO content_chunks(file_path, drive_id, chunk_index, content, char_offset, token_count, kind) VALUES (?, ?, 0, '', 0, 0, 'image') RETURNING id"
    ).get(path, driveId) as { id: number };
    await db.search.insertVectors([{ chunkId: chunk.id, driveId: ctx.driveId, vector: new Float32Array(VECTOR) }]);
    await rawDb(db).prepare("UPDATE files SET image_embedding_status = 'indexed' WHERE path = ?").run(path);
    if (operation === "edit") await edit(ctx, { path, old_string: "old", new_string: "new" });
    else if (operation === "append") await append(ctx, { path, content: " appended" });
    else await write(ctx, { path, content: "new text" });
    expect(await status(db, path)).toBeNull();
    expect(await chunks(db, path)).toHaveLength(0);
    expect(await rawDb(db).prepare("SELECT chunk_id FROM chunk_vectors WHERE chunk_id = ?").get(chunk.id)).toBeNull();
  });

  test("the image job waits until a text migration releases its slot", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await write(ctx, { path: "/note.txt", content: "migration text" });
    await writeRaw(ctx, { path: "/picture.png", bytes: IMAGE });
    await pending(db, "/picture.png");
    const gate = signal();
    const textStarted = signal();
    let imageCalls = 0;
    const provider: EmbeddingProvider = {
      ...PROVIDER,
      async embedDocuments(texts, options) {
        textStarted.resolve();
        await gate.promise;
        return PROVIDER.embedDocuments(texts, options);
      },
      async embedParts(parts) { imageCalls++; return PROVIDER.embedParts(parts); },
    };
    const textRun = runPendingEmbeddings(db, s3, provider, OPTIONS);
    await textStarted.promise;
    const imageRun = runPendingImageEmbeddings(db, s3, provider, OPTIONS);
    await Bun.sleep(0);
    const callsDuringMigration = imageCalls;
    gate.resolve();
    await Promise.all([textRun, imageRun]);
    expect(callsDuringMigration).toBe(0);
    expect(imageCalls).toBe(1);
    expect(await status(db, "/picture.png")).toBe("indexed");
  });

  test("failed warmup leaves image statuses unchanged", async () => {
    const { ctx, db, s3, driveId } = await createTestContext();
    await writeRaw(ctx, { path: "/boot.png", bytes: IMAGE });
    await writeRaw(ctx, { path: "/poison.png", bytes: IMAGE });
    await pending(db, "/poison.png");
    const version = await readCurrentVersion(db, { path: "/poison.png", driveId });
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('image_job_current', ?)")
      .run(JSON.stringify({ driveId, path: "/poison.png", version }));
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_format', 'old:v2')").run();
    const provider = { ...PROVIDER, async embedQuery() { throw new Error("Model unavailable"); } };
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const migration = await runEmbeddingMigration(db, s3, provider, {
        ...OPTIONS,
        afterMigration: async () => { expect(await prepareImageEmbeddings(db, provider)).toBe(false); },
      });
      expect(migration).toBeNull();
      expect(await status(db, "/boot.png")).toBeNull();
      expect(await status(db, "/poison.png")).toBe("pending");
      expect(await rawDb(db).prepare("SELECT value FROM meta WHERE key = 'image_job_current'").get()).not.toBeNull();
    } finally {
      error.mockRestore();
    }
  });

  test("failed warmup preserves indexed text, images, and vectors", async () => {
    const { ctx, db, s3, driveId } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/old.png", bytes: IMAGE });
    await pending(db, "/old.png");
    await runPendingImageEmbeddings(db, s3, PROVIDER, OPTIONS);
    await write(ctx, { path: "/old.txt", content: "old indexed text" });
    await indexFileEmbeddings(db, PROVIDER, {
      path: "/old.txt", driveId, content: "old indexed text",
      version: await readCurrentVersion(db, { path: "/old.txt", driveId }) ?? null,
    });
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_format', 'old:v2') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    const images = await chunks(db, "/old.png");
    const text = await chunks(db, "/old.txt", "text");
    const vectors = await rawDb(db).prepare("SELECT chunk_id, embedding FROM chunk_vectors ORDER BY chunk_id").all();
    const provider = { ...PROVIDER, async embedQuery() { throw new Error("Model unavailable"); } };
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      await runEmbeddingMigration(db, s3, provider, {
        ...OPTIONS,
        afterMigration: async () => { await prepareImageEmbeddings(db, provider); },
      });
      expect(await status(db, "/old.png")).toBe("indexed");
      expect(await chunks(db, "/old.png")).toEqual(images);
      expect(await chunks(db, "/old.txt", "text")).toEqual(text);
      expect(await rawDb(db).prepare("SELECT chunk_id, embedding FROM chunk_vectors ORDER BY chunk_id").all()).toEqual(vectors);
      expect(await rawDb(db).prepare("SELECT value FROM meta WHERE key = 'embedding_format'").get()).toEqual({ value: "old:v2" });
    } finally {
      error.mockRestore();
    }
  });

  test("a queued image job waits for failed warmup and defers on the old format", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await writeRaw(ctx, { path: "/queued.png", bytes: IMAGE });
    await pending(db, "/queued.png");
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_format', 'old:v2')").run();
    const started = signal();
    const gate = signal();
    let imageCalls = 0;
    const provider = {
      ...PROVIDER,
      async embedQuery() { started.resolve(); await gate.promise; throw new Error("Model unavailable"); },
      async embedParts(parts: Parameters<typeof PROVIDER.embedParts>[0]) { imageCalls++; return PROVIDER.embedParts(parts); },
    };
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const migration = runEmbeddingMigration(db, s3, provider, OPTIONS);
      await started.promise;
      const queued = scheduleImageEmbeddings(db, s3, provider, OPTIONS);
      expect(imageCalls).toBe(0);
      gate.resolve();
      expect(await migration).toBeNull();
      await queued;
      expect(imageCalls).toBe(0);
      expect(await status(db, "/queued.png")).toBe("pending");
    } finally {
      gate.resolve();
      error.mockRestore();
    }
  });

  test("the scheduler runs one job and processes files queued during it", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await prepareEmbeddingMigration(db, PROVIDER);
    await writeRaw(ctx, { path: "/first.png", bytes: IMAGE });
    await pending(db, "/first.png");
    const gate = signal();
    const started = signal();
    let calls = 0;
    let active = 0;
    let peak = 0;
    const provider: EmbeddingProvider = {
      ...PROVIDER,
      async embedParts(parts) {
        peak = Math.max(peak, ++active);
        if (++calls === 1) { started.resolve(); await gate.promise; }
        active--;
        return PROVIDER.embedParts(parts);
      },
    };
    const first = scheduleImageEmbeddings(db, s3, provider, OPTIONS);
    await started.promise;
    await writeRaw(ctx, { path: "/second.png", bytes: IMAGE });
    await pending(db, "/second.png");
    const second = scheduleImageEmbeddings(db, s3, provider, OPTIONS);
    gate.resolve();
    await Promise.all([first, second]);
    expect(peak).toBe(1);
    expect(calls).toBe(2);
    expect(await status(db, "/first.png")).toBe("indexed");
    expect(await status(db, "/second.png")).toBe("indexed");
  });
});
