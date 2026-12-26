import { eq, and } from "drizzle-orm";
import { schema } from "../db/index.js";
import { deleteChunks, readCurrentVersion, scheduleEmbedding, type ChunkDeleteScope } from "../search/pipeline.js";
import { canRenderPdfPages } from "../search/pdf.js";
import { imageEligible, queueImageEmbeddings } from "../search/image-embedding.js";
import { schedulePendingEmbeddings } from "../search/embedding-migration.js";
import { runDetached } from "../otel.js";
import type { OpContext } from "./types.js";
import { detectMimeType, extractIndexableText, indexableTextOf, type IndexableText } from "./mime.js";
import { createVersion } from "./versioning.js";

/** One transaction: each chunk's vector is its own DELETE, and a commit each would be an fsync each. */
export async function clearSearchData(ctx: OpContext, path: string, kind: ChunkDeleteScope): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    if (kind !== "image") await tx.search.deleteDocument({ path, driveId: ctx.driveId });
    await deleteChunks(tx, { path, driveId: ctx.driveId }, kind);
    await tx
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
  }, { snapshot: true, join: true });
}

export async function indexTextForSearch(
  ctx: OpContext,
  path: string,
  content: string,
  pageStarts?: number[]
): Promise<void> {
  const version = await readCurrentVersion(ctx.db, { path, driveId: ctx.driveId });
  const pdfPageImages = await canRenderPdfPages(ctx.embeddingProvider);
  const indexed = await ctx.db.transaction(async (tx) => {
    if ((await readCurrentVersion(tx, { path, driveId: ctx.driveId })) !== version) return false;
    await indexText(ctx, path, content, pdfPageImages);
    return true;
  }, { snapshot: true });
  // `undefined`: no live file, so there is no version to embed for.
  if (indexed && version !== undefined) embedText(ctx, path, content, version, pageStarts);
}

/**
 * The rows of a text file's index, `pending` status included. Runs inside a transaction that knows the
 * content is current. After its commit the caller starts the job with `embedText`.
 *
 * It always updates the file's row, for its image status or its text status, so a newer version that
 * lands meanwhile conflicts with this transaction.
 */
async function indexText(ctx: OpContext, path: string, content: string, pdfPageImages: boolean): Promise<void> {
  const { files } = schema;
  const thisFile = and(eq(files.path, path), eq(files.driveId, ctx.driveId));
  const file = await ctx.db.select({ mime: files.contentType }).from(files).where(thisFile).get();
  const mime = file?.mime ?? detectMimeType(path);
  if (!imageEligible(ctx.embeddingProvider, mime, pdfPageImages, ctx.driveId)) {
    await clearSearchData(ctx, path, "image");
  }
  await ctx.db.search.putDocument({ path, driveId: ctx.driveId, content });
  if (ctx.embeddingProvider) {
    await ctx.db.update(files).set({ embeddingStatus: "pending" }).where(thisFile).run();
  }
}

/** Starts the embedding job. Never inside a transaction: a rollback would leave the job, with text nobody stored. */
export function embedText(ctx: OpContext, path: string, content: string, version: string | null, pageStarts?: number[]): void {
  runDetached(() => {
    const queued = scheduleEmbedding(ctx.db, ctx.embeddingProvider ?? null, {
      path,
      driveId: ctx.driveId,
      content,
      version,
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
 *
 * `page` is the `htmlPageText` of the content. The caller reads it before it
 * stores the object: a long page lets other requests run while it is read.
 */
export async function createIndexedVersion(
  ctx: OpContext,
  params: Parameters<typeof createVersion>[1] & { contentType: string },
  content: string | Uint8Array | null,
  settle: () => Promise<void>,
  page: IndexableText | null | undefined
): Promise<number> {
  const { path, contentType } = params;
  const isPdf = contentType === "application/pdf";
  if (typeof content !== "string" && (isPdf || imageEligible(ctx.embeddingProvider, contentType, false, ctx.driveId))) {
    const version = await createVersion(ctx, params);
    await indexBytesForSearch(ctx, path, content, contentType);
    return version;
  }
  const text = page !== undefined
    ? page?.text ?? null
    : typeof content === "string"
      ? await indexableTextOf(content, contentType)
      : content && ((await extractIndexableText(content, contentType))?.text ?? null);
  const pdfPageImages = isPdf && (await canRenderPdfPages(ctx.embeddingProvider));
  const version = await createVersion(ctx, params, async () => {
    if (text === null) await clearSearchData(ctx, path, "all");
    else await indexText(ctx, path, text, pdfPageImages);
    await settle();
  });
  if (text !== null) embedText(ctx, path, text, String(version));
  return version;
}

/** `page` is the `htmlPageText` of the bytes, when the caller read it before it recorded the version. */
export async function indexBytesForSearch(
  ctx: OpContext,
  path: string,
  bytes: Uint8Array | null,
  contentType: string,
  page?: IndexableText | null
): Promise<string | null> {
  const provider = ctx.embeddingProvider;
  const version = await readCurrentVersion(ctx.db, { path, driveId: ctx.driveId });
  const pdfPageImages = await canRenderPdfPages(provider);
  const extracted = page === undefined ? bytes && await extractIndexableText(bytes, contentType) : page;
  const imagePending = imageEligible(provider, contentType, pdfPageImages, ctx.driveId);
  const current = await ctx.db.transaction(async (tx) => {
    if ((await readCurrentVersion(tx, { path, driveId: ctx.driveId })) !== version) return false;
    await clearSearchData(ctx, path, extracted === null ? "all" : "image");
    if (imagePending) {
      await tx.update(schema.files).set({ imageEmbeddingStatus: "pending" })
        .where(and(eq(schema.files.path, path), eq(schema.files.driveId, ctx.driveId))).run();
    }
    return true;
  }, { snapshot: true });
  if (!current) return null;
  if (extracted !== null) {
    await indexTextForSearch(ctx, path, extracted.text, extracted.pageStarts);
  }
  if (imagePending) {
    queueImageEmbeddings(ctx);
  }
  return extracted?.text ?? null;
}
