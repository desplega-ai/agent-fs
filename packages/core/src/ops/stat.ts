import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, StatParams, StatResult } from "./types.js";
import { getS3Key } from "./versioning.js";
import { NotFoundError } from "../errors.js";
import { LocalStorageAdapter } from "../storage/local-adapter.js";
import { normalizePath } from "./paths.js";

export async function stat(
  ctx: OpContext,
  params: StatParams
): Promise<StatResult> {
  const path = normalizePath(params.path);

  // An open storage intent means that an unfinished write may have replaced the stored bytes.
  const headVersion = (column: "content_hash" | "etag") => sql<string | null>`(
    SELECT v.${sql.identifier(column)} FROM file_versions v
    WHERE v.path = files.path AND v.drive_id = files.drive_id
      AND NOT EXISTS (SELECT 1 FROM storage_intents i WHERE i.path = v.path AND i.drive_id = v.drive_id)
    ORDER BY v.version DESC LIMIT 1
  )`;

  // One statement: the hash and etag belong to the same moment as the file row, and a database server is asked once.
  const dbFile = await ctx.db
    .select({
      ...getTableColumns(schema.files),
      contentHash: headVersion("content_hash"),
      etag: headVersion("etag"),
    })
    .from(schema.files)
    .where(
      and(
        eq(schema.files.path, path),
        eq(schema.files.driveId, ctx.driveId)
      )
    )
    .get();

  // The database answers for a live file whose last write finished, which saves a storage
  // round trip. Storage answers for the rest: no row, a deleted row, a row without these
  // values, or an open storage intent (no etag then). The local backend is always asked: its
  // write etag is a content hash, not the etag its HEAD returns, and its HEAD is a local read.
  const fromDb = !(ctx.s3 instanceof LocalStorageAdapter);
  const object =
    fromDb && dbFile && !dbFile.isDeleted && dbFile.etag && dbFile.contentType
      ? { size: dbFile.size, contentType: dbFile.contentType, etag: dbFile.etag, lastModified: dbFile.modifiedAt }
      : await headStored(ctx, path);

  return {
    path,
    size: object.size,
    contentType: object.contentType,
    author: dbFile?.author ?? "unknown",
    currentVersion: dbFile?.currentVersionId
      ? parseInt(dbFile.currentVersionId)
      : undefined,
    createdAt: dbFile?.createdAt ?? new Date(),
    modifiedAt: dbFile?.modifiedAt ?? object.lastModified ?? new Date(),
    isDeleted: dbFile?.isDeleted ?? false,
    embeddingStatus: dbFile?.embeddingStatus ?? undefined,
    etag: object.etag,
    contentHash: dbFile?.contentHash ?? undefined,
  };
}

async function headStored(ctx: OpContext, path: string) {
  try {
    return await ctx.s3.headObject(getS3Key(ctx.orgId, ctx.driveId, path));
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
}
