import { eq, and } from "drizzle-orm";
import type { OpContext, MvParams, MvResult } from "./types.js";
import {
  getS3Key,
  createVersion,
  assertExpectedVersion,
  assertDriveBudget,
} from "./versioning.js";
import { indexFile, indexedContent, removeFromIndex } from "../search/fts.js";
import { readCurrentVersion } from "../search/pipeline.js";
import { schema } from "../db/index.js";
import { extractIndexableText, copiedMimeType, htmlPageText, isHtmlMimeType } from "./mime.js";
import { clearSearchData, indexTextForSearch } from "./search-index.js";
import { invalidateDriveGlobListings } from "./glob-cache.js";
import { normalizePath } from "./paths.js";
import { NotFoundError, ValidationError } from "../errors.js";
import { favoritesAfterMove } from "./favorite.js";
import { imageEligible, queueImageEmbeddings } from "../search/image-embedding.js";
import { canRenderPdfPages } from "../search/pdf.js";
import { withPathLock } from "./path-lock.js";
import { withStorageIntent } from "./storage-intent.js";
import { copiedContent } from "./copied-content.js";

export async function mv(
  ctx: OpContext,
  params: MvParams
): Promise<MvResult> {
  const from = normalizePath(params.from);
  const to = normalizePath(params.to);
  if (from === to) {
    throw new ValidationError("Source and destination are the same path");
  }
  const pdfPageImages = await canRenderPdfPages(ctx.embeddingProvider);
  return withPathLock(ctx.driveId, [from, to], async () => {
    const fromKey = getS3Key(ctx.orgId, ctx.driveId, from);
    const toKey = getS3Key(ctx.orgId, ctx.driveId, to);

    // Optimistic concurrency: caller asserts the head of the *source* file.
    // If something else has bumped the source between read and mv, fail loudly.
    if (params.expectedVersion !== undefined) {
      await assertExpectedVersion(ctx, from, params.expectedVersion);
    }

    // 1. Copy to new location
    let head;
    try {
      head = await ctx.s3.headObject(fromKey);
    } catch (err: any) {
      if (
        err?.name === "NotFound" ||
        err?.name === "NoSuchKey" ||
        err?.$metadata?.httpStatusCode === 404
      ) {
        throw new NotFoundError(`File not found: ${from}`, { path: from });
      }
      throw err;
    }
    assertDriveBudget(ctx, head.size, [from, to]);
    const contentType = copiedMimeType(head.contentType, to);
    return withStorageIntent(ctx, [
      { path: to, op: "mv", message: params.message ?? `Moved from ${from}` },
      { path: from, op: "mv", message: `Moved to ${to}` },
    ], async () => {
      const copyResult = await ctx.s3.copyObject(
        fromKey,
        toKey,
        contentType === head.contentType ? undefined : contentType,
      );
      invalidateDriveGlobListings(ctx.orgId, ctx.driveId);

      const preserveImages = imageEligible(ctx.embeddingProvider, contentType, pdfPageImages, ctx.driveId);
      const preserveText = contentType === "application/pdf" || preserveImages;
      // 2. Hash and searchable bytes of the copy
      const { contentHash, body } = await copiedContent(ctx, { from, to, etag: copyResult.etag, contentType, needText: !preserveText });
      const page = body ? await htmlPageText(body, contentType) : undefined;
      const pdfText = contentType === "application/pdf"
        ? indexedContent(ctx.db, { path: from, driveId: ctx.driveId })
        : null;

      // 3. Create version on new path
      const version = await createVersion(ctx, {
        path: to,
        s3VersionId: copyResult.versionId ?? "",
        operation: "write",
        message: params.message ?? `Moved from ${from}`,
        size: head.size,
        etag: copyResult.etag,
        contentType,
        contentHash,
      });
      const targetVersion = readCurrentVersion(ctx.db, { path: to, driveId: ctx.driveId });

      // 4. Delete original
      await ctx.s3.deleteObject(fromKey);

      // 5. Mark old path as deleted
      await createVersion(ctx, {
        path: from,
        s3VersionId: "",
        operation: "delete",
        message: `Moved to ${to}`,
      });

      // Read after the tombstone: from here the source's own embedding job writes neither chunks nor a status.
      const sourceFile = ctx.db.select({
        imageStatus: schema.files.imageEmbeddingStatus,
        textStatus: schema.files.embeddingStatus,
      }).from(schema.files).where(and(eq(schema.files.path, from), eq(schema.files.driveId, ctx.driveId))).get();
      // Without a provider "pending" is the lasting status of a file, not a job to start.
      const textPending = !!ctx.embeddingProvider && sourceFile?.textStatus === "pending";
      removeFromIndex(ctx.db, { path: from, driveId: ctx.driveId });
      // A PDF moves with its search text, so only one that still waits for its embedding is read.
      const textBytes = body ?? (preserveText && textPending ? (await ctx.s3.getObject(toKey)).body : null);
      const extracted = textBytes && (!preserveText || textPending)
        ? page === undefined ? await extractIndexableText(textBytes, contentType) : page
        : null;
      // Not dead under the path lock: it still guards a writer in another process (the lock is per-process).
      if (readCurrentVersion(ctx.db, { path: to, driveId: ctx.driveId }) === targetVersion) {
        clearSearchData(ctx, to, "all");
        if (!preserveImages) clearSearchData(ctx, from, "image");
        const content = preserveText ? pdfText : extracted?.text;
        if (content !== null && content !== undefined) {
          indexFile(ctx.db, { path: to, driveId: ctx.driveId, content });
        }
        // An HTML page renamed to another type is indexed as its source from now on, so its chunks no longer match.
        const sameText = preserveText ||
          (extracted !== null && isHtmlMimeType(head.contentType ?? contentType) === isHtmlMimeType(contentType));
        if (sameText) {
          // Move chunks in place so their vectors keep the same IDs.
          ctx.db.update(schema.contentChunks).set({ filePath: to })
            .where(and(eq(schema.contentChunks.filePath, from), eq(schema.contentChunks.driveId, ctx.driveId))).run();
        } else {
          clearSearchData(ctx, from, "text");
        }
        ctx.db.update(schema.files).set({
          imageEmbeddingStatus: preserveImages ? sourceFile?.imageStatus ?? null : null,
          embeddingStatus: sameText ? sourceFile?.textStatus ?? null : null,
        }).where(and(eq(schema.files.path, to), eq(schema.files.driveId, ctx.driveId))).run();
        // A pending source has no job for the new path, so start one.
        if (extracted !== null && (!sameText || textPending)) {
          // Plain text stored under a .pdf name has no PDF text: keep what the index held.
          const { text, pageStarts } = extracted.text || !content ? extracted : { text: content, pageStarts: undefined };
          await indexTextForSearch(ctx, to, text, pageStarts);
        }
        if (preserveImages && sourceFile?.imageStatus === "pending") queueImageEmbeddings(ctx);
      } else {
        clearSearchData(ctx, from, "all");
      }

      // Stars follow the file.
      await favoritesAfterMove(ctx, from, to);

      return { from, to, version };
    });
  });
}
