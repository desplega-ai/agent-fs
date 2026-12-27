import { eq, and, isNull } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, RmParams, RmResult } from "./types.js";
import {
  getS3Key,
  createVersion,
  assertExpectedVersion,
} from "./versioning.js";
import { clearSearchData } from "./search-index.js";
import { publishDriveEvent } from "../events/bus.js";
import { normalizePath } from "./paths.js";
import { favoritesAfterRemove } from "./favorite.js";
import { withPathLock } from "./path-lock.js";
import { withStorageIntent } from "./storage-intent.js";
import { endFileShares } from "./share.js";
import { NotFoundError } from "../errors.js";

/** True when a live file sits at `path`: a non-deleted row or a stored object. */
async function fileExists(ctx: OpContext, path: string, s3Key: string): Promise<boolean> {
  const row = await ctx.db
    .select({ path: schema.files.path })
    .from(schema.files)
    .where(
      and(
        eq(schema.files.path, path),
        eq(schema.files.driveId, ctx.driveId),
        eq(schema.files.isDeleted, false)
      )
    )
    .get();
  if (row) return true;
  try {
    await ctx.s3.headObject(s3Key);
    return true;
  } catch (err: any) {
    // S3 misses surface as `NotFound`, the local adapter as `NoSuchKey`.
    if (
      err?.name === "NotFound" ||
      err?.name === "NoSuchKey" ||
      err?.$metadata?.httpStatusCode === 404
    ) {
      return false;
    }
    throw err;
  }
}

export async function rm(
  ctx: OpContext,
  params: RmParams
): Promise<RmResult> {
  const path = normalizePath(params.path);
  const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);

  return withPathLock(ctx.driveId, [path], async () => {
    // Optimistic concurrency: assert the head version we are deleting.
    if (params.expectedVersion !== undefined) {
      await assertExpectedVersion(ctx, path, params.expectedVersion);
    }

    // Nothing to delete: answer NOT_FOUND like cat/stat/edit, before any
    // version row, tombstone or file.changed webhook is written.
    if (!(await fileExists(ctx, path, s3Key))) {
      throw new NotFoundError(`File not found: ${path}`, { path });
    }

    return withStorageIntent(ctx, [{ path, op: "rm" }], async () => {
      await endFileShares(ctx, path);

      // 1. Delete from S3 (creates delete marker if versioning enabled)
      await ctx.s3.deleteObject(s3Key);

      // 2. Create version record and clear search data
      await createVersion(ctx, {
        path,
        s3VersionId: "",
        operation: "delete",
      }, () => clearSearchData(ctx, path, "all"));

      await finishRemove(ctx, path);
      return { path, deleted: true };
    });
  });
}

/**
 * The database side of `rm` after the delete version row: search data,
 * comments and stars. Also run by crash recovery (storage-intent.ts).
 */
export async function finishRemove(ctx: OpContext, path: string): Promise<void> {
  // 3. Clear search data (already gone after rm's own commit; crash recovery needs it)
  await clearSearchData(ctx, path, "all");

  // 4. Soft-delete comments on this file
  const now = new Date();
  const deletedComments = await ctx.db.transaction(async (tx) => {
    const threads = await tx
      .select({ id: schema.comments.id, path: schema.comments.path })
      .from(schema.comments)
      .where(
        and(
          eq(schema.comments.path, path),
          eq(schema.comments.driveId, ctx.driveId),
          isNull(schema.comments.parentId),
          eq(schema.comments.isDeleted, false)
        )
      )
      .all();
    await tx
      .update(schema.comments)
      .set({ isDeleted: true, updatedAt: now })
      .where(
        and(
          eq(schema.comments.path, path),
          eq(schema.comments.driveId, ctx.driveId)
        )
      )
      .run();
    return threads;
  });

  for (const comment of deletedComments) {
    publishDriveEvent({
      type: "comment.changed",
      driveId: ctx.driveId,
      path: comment.path,
      commentId: comment.id,
      parentId: null,
      action: "deleted",
      actor: ctx.userId,
      at: now.toISOString(),
    });
  }

  // 5. Drop every user's star on the file (and on folders it emptied)
  await favoritesAfterRemove(ctx, path);
}
