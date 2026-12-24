import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, StatParams, StatResult } from "./types.js";
import { getS3Key } from "./versioning.js";
import { NotFoundError } from "../errors.js";
import { normalizePath } from "./paths.js";

export async function stat(
  ctx: OpContext,
  params: StatParams
): Promise<StatResult> {
  const path = normalizePath(params.path);
  const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);

  // Check S3
  let s3Head;
  try {
    s3Head = await ctx.s3.headObject(s3Key);
  } catch (err: any) {
    // S3 `headObject` misses surface as `NotFound`; the local-FS adapter
    // translates misses to the `NoSuchKey` shape every other op branches on
    // (cat/append/edit/tail/signed-url). Handle both so a missing file is a
    // clean NOT_FOUND on every backend rather than a raw 500.
    if (
      err?.name === "NotFound" ||
      err?.name === "NoSuchKey" ||
      err?.$metadata?.httpStatusCode === 404
    ) {
      throw new NotFoundError(`File not found: ${path}`, {
        path,
      });
    }
    throw err;
  }

  // One statement: the hash belongs to the same moment as the file row, and a database server is asked once.
  const dbFile = await ctx.db
    .select({
      ...getTableColumns(schema.files),
      // An open storage intent means that an unfinished write may have replaced the stored bytes.
      contentHash: sql<string | null>`(
        SELECT v.content_hash FROM file_versions v
        WHERE v.path = files.path AND v.drive_id = files.drive_id
          AND NOT EXISTS (SELECT 1 FROM storage_intents i WHERE i.path = v.path AND i.drive_id = v.drive_id)
        ORDER BY v.version DESC LIMIT 1
      )`,
    })
    .from(schema.files)
    .where(
      and(
        eq(schema.files.path, path),
        eq(schema.files.driveId, ctx.driveId)
      )
    )
    .get();

  return {
    path,
    size: s3Head.size,
    contentType: s3Head.contentType,
    author: dbFile?.author ?? "unknown",
    currentVersion: dbFile?.currentVersionId
      ? parseInt(dbFile.currentVersionId)
      : undefined,
    createdAt: dbFile?.createdAt ?? new Date(),
    modifiedAt: dbFile?.modifiedAt ?? s3Head.lastModified ?? new Date(),
    isDeleted: dbFile?.isDeleted ?? false,
    embeddingStatus: dbFile?.embeddingStatus ?? undefined,
    etag: s3Head.etag,
    contentHash: dbFile?.contentHash ?? undefined,
  };
}
