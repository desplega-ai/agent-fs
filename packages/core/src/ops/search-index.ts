import { eq, and } from "drizzle-orm";
import { schema } from "../db/index.js";
import { removeFromIndex, indexFile } from "../search/fts.js";
import { deleteChunks, readCurrentVersion, scheduleEmbedding, type ChunkDeleteScope } from "../search/pipeline.js";
import { canRenderPdfPages } from "../search/pdf.js";
import { imageEligible, queueImageEmbeddings } from "../search/image-embedding.js";
import { schedulePendingEmbeddings } from "../search/embedding-migration.js";
import { runDetached } from "../otel.js";
import type { OpContext } from "./types.js";
import { detectMimeType, extractIndexableText, indexableTextOf } from "./mime.js";
import { createVersion } from "./versioning.js";

/**
 * One transaction: each chunk's vector is its own DELETE, and a commit each
 * would be an fsync each. It starts with a read, so it takes the write lock
 * first: SQLite never waits for the lock halfway through a transaction.
 */
export function clearSearchData(ctx: OpContext, path: string, kind: ChunkDeleteScope): void {
  ctx.db.transaction(() => {
    if (kind !== "image") removeFromIndex(ctx.db, { path, driveId: ctx.driveId });
    deleteChunks(ctx.db, { path, driveId: ctx.driveId }, kind);
    ctx.db
      .update(schema.files)
      .set({
        ...(kind !== "image" ? { embeddingStatus: null } : {}),
        ...(kind !== "text" ? { imageEmbeddingStatus: null } : {}),
      })
      .where(
        and(
          eq(schema.files.path, path),
          eq(schema.files.driveId, ctx.driveId)
        )
      )
      .run();
  }, { behavior: "immediate" });
}

export async function indexTextForSearch(
  ctx: OpContext,
  path: string,
  content: string,
  pageStarts?: number[]
): Promise<void> {
  const version = readCurrentVersion(ctx.db, { path, driveId: ctx.driveId });
  const pdfPageImages = await canRenderPdfPages(ctx.embeddingProvider);
  if (readCurrentVersion(ctx.db, { path, driveId: ctx.driveId }) !== version) return;
  indexText(ctx, path, content, pdfPageImages);
  embedText(ctx, path, content, pageStarts);
}

/** The rows of a text file's index, `pending` status included. The caller then starts the job with `embedText`. */
function indexText(ctx: OpContext, path: string, content: string, pdfPageImages: boolean): void {
  const file = ctx.db.select({ mime: schema.files.contentType }).from(schema.files)
    .where(and(eq(schema.files.path, path), eq(schema.files.driveId, ctx.driveId))).get();
  const mime = file?.mime ?? detectMimeType(path);
  if (!imageEligible(ctx.embeddingProvider, mime, pdfPageImages, ctx.driveId)) {
    clearSearchData(ctx, path, "image");
  }
  indexFile(ctx.db, { path, driveId: ctx.driveId, content });
  if (ctx.embeddingProvider) {
    ctx.db.update(schema.files).set({ embeddingStatus: "pending" })
      .where(and(eq(schema.files.path, path), eq(schema.files.driveId, ctx.driveId))).run();
  }
}

/** Starts the embedding job. Never inside a transaction: a rollback would leave the job, with text nobody stored. */
function embedText(ctx: OpContext, path: string, content: string, pageStarts?: number[]): void {
  runDetached(() => {
    const queued = scheduleEmbedding(ctx.db, ctx.embeddingProvider ?? null, {
      path,
      driveId: ctx.driveId,
      content,
      pageStarts,
    });
    if (!queued) void schedulePendingEmbeddings(ctx.db, ctx.s3, ctx.embeddingProvider!);
  });
}

/**
 * Records the version of the content an op just stored, together with its
 * search index and the end of its storage intent (`settle`), in one commit.
 * An HTML page is indexed as its text, and one that opts out leaves the index.
 *
 * Bytes of a PDF, or of an image the provider can embed, keep separate commits:
 * their extraction is slow or runs in the background, and the version row must
 * not wait for it.
 */
export async function createIndexedVersion(
  ctx: OpContext,
  params: Parameters<typeof createVersion>[1] & { contentType: string },
  content: string | Uint8Array,
  settle: () => void
): Promise<number> {
  const { path, contentType } = params;
  const isPdf = contentType === "application/pdf";
  if (typeof content !== "string" && (isPdf || imageEligible(ctx.embeddingProvider, contentType, false, ctx.driveId))) {
    const version = await createVersion(ctx, params);
    await indexBytesForSearch(ctx, path, content, contentType);
    return version;
  }
  const text = typeof content === "string"
    ? indexableTextOf(content, contentType)
    : (await extractIndexableText(content, contentType))?.text ?? null;
  const pdfPageImages = isPdf && (await canRenderPdfPages(ctx.embeddingProvider));
  const version = await createVersion(ctx, params, () => {
    if (text === null) clearSearchData(ctx, path, "all");
    else indexText(ctx, path, text, pdfPageImages);
    settle();
  });
  if (text !== null) embedText(ctx, path, text);
  return version;
}

export async function indexBytesForSearch(
  ctx: OpContext,
  path: string,
  bytes: Uint8Array,
  contentType: string
): Promise<string | null> {
  const provider = ctx.embeddingProvider;
  const version = readCurrentVersion(ctx.db, { path, driveId: ctx.driveId });
  const pdfPageImages = await canRenderPdfPages(provider);
  const extracted = await extractIndexableText(bytes, contentType);
  if (readCurrentVersion(ctx.db, { path, driveId: ctx.driveId }) !== version) return null;
  clearSearchData(ctx, path, "image");
  const imagePending = imageEligible(provider, contentType, pdfPageImages, ctx.driveId);
  if (imagePending) {
    ctx.db.update(schema.files).set({ imageEmbeddingStatus: "pending" })
      .where(and(eq(schema.files.path, path), eq(schema.files.driveId, ctx.driveId))).run();
  }
  if (extracted === null) {
    clearSearchData(ctx, path, "text");
  } else {
    await indexTextForSearch(ctx, path, extracted.text, extracted.pageStarts);
  }
  if (imagePending) {
    queueImageEmbeddings(ctx);
  }
  return extracted?.text ?? null;
}
