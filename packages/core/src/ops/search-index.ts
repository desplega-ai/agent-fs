import { eq, and } from "drizzle-orm";
import { schema } from "../db/index.js";
import { removeFromIndex, indexFile } from "../search/fts.js";
import { deleteChunks, readCurrentVersion, scheduleEmbedding, type ChunkDeleteScope } from "../search/pipeline.js";
import { canRenderPdfPages } from "../search/pdf.js";
import { imageEligible, queueImageEmbeddings } from "../search/image-embedding.js";
import { schedulePendingEmbeddings } from "../search/embedding-migration.js";
import type { OpContext } from "./types.js";
import { detectMimeType, extractIndexableText, type IndexableText } from "./mime.js";

export function clearSearchData(ctx: OpContext, path: string, kind: ChunkDeleteScope): void {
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
  const file = ctx.db.select({ mime: schema.files.contentType }).from(schema.files)
    .where(and(eq(schema.files.path, path), eq(schema.files.driveId, ctx.driveId))).get();
  const mime = file?.mime ?? detectMimeType(path);
  if (!imageEligible(ctx.embeddingProvider, mime, pdfPageImages, ctx.driveId)) {
    clearSearchData(ctx, path, "image");
  }
  indexFile(ctx.db, { path, driveId: ctx.driveId, content });
  const queued = scheduleEmbedding(ctx.db, ctx.embeddingProvider ?? null, {
    path,
    driveId: ctx.driveId,
    content,
    pageStarts,
  });
  if (!queued) void schedulePendingEmbeddings(ctx.db, ctx.s3, ctx.embeddingProvider!);
}

/**
 * Indexes the `indexableTextOf` a write, edit or append. The caller reads it before
 * it records the version. An HTML page that opts out (`null`) leaves the index.
 */
export async function indexContentForSearch(ctx: OpContext, path: string, text: string | null): Promise<void> {
  if (text === null) clearSearchData(ctx, path, "all");
  else await indexTextForSearch(ctx, path, text);
}

/** `page` is the `htmlPageText` of the bytes, when the caller read it before it recorded the version. */
export async function indexBytesForSearch(
  ctx: OpContext,
  path: string,
  bytes: Uint8Array,
  contentType: string,
  page?: IndexableText | null
): Promise<string | null> {
  const provider = ctx.embeddingProvider;
  const version = readCurrentVersion(ctx.db, { path, driveId: ctx.driveId });
  const pdfPageImages = await canRenderPdfPages(provider);
  const extracted = page === undefined ? await extractIndexableText(bytes, contentType) : page;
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
