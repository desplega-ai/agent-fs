import { eq, and } from "drizzle-orm";
import { createHash } from "node:crypto";
import { schema } from "../db/index.js";
import type { OpContext, RevertParams, RevertResult } from "./types.js";
import {
  getS3Key,
  createVersion,
  assertExpectedVersion,
  assertDriveBudget,
} from "./versioning.js";
import { NotFoundError, AgentFSError } from "../errors.js";
import { assertCapability } from "../storage/capabilities.js";
import { detectMimeType, htmlPageText } from "./mime.js";
import { indexBytesForSearch } from "./search-index.js";
import { normalizePath } from "./paths.js";
import { withPathLock } from "./path-lock.js";
import { withStorageIntent } from "./storage-intent.js";

export async function revert(
  ctx: OpContext,
  params: RevertParams
): Promise<RevertResult> {
  const path = normalizePath(params.path);
  // Capability gate: a backend without object versioning can never retrieve
  // old content by version handle, so fail fast with a typed, friendly error
  // rather than a raw S3/FS error later. (The narrower VERSIONING_REQUIRED
  // case below covers a versioning-capable backend whose row lacks a handle.)
  assertCapability(ctx.s3, "versioning", "revert");

  return withPathLock(ctx.driveId, [path], async () => {
    // Optimistic concurrency: head must match expectedVersion before
    // a new revert version is created on top of it.
    if (params.expectedVersion !== undefined) {
      await assertExpectedVersion(ctx, path, params.expectedVersion);
    }

    // 1. Find the target version
    const targetVersion = ctx.db
      .select()
      .from(schema.fileVersions)
      .where(
        and(
          eq(schema.fileVersions.path, path),
          eq(schema.fileVersions.driveId, ctx.driveId),
          eq(schema.fileVersions.version, params.version)
        )
      )
      .get();

    if (!targetVersion) {
      throw new NotFoundError(
        `Version ${params.version} not found for ${path}`,
        { path }
      );
    }

    if (!targetVersion.s3VersionId) {
      throw new AgentFSError(
        "VERSIONING_REQUIRED",
        "S3 versioning required for revert",
        "Enable S3 versioning on the bucket"
      );
    }

    // 2. Get the old content from S3 using versionId
    const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);
    const oldContent = await ctx.s3.getObject(s3Key, targetVersion.s3VersionId);
    const contentType = detectMimeType(path);
    const page = await htmlPageText(oldContent.body, contentType);
    assertDriveBudget(ctx, oldContent.body.length, [path]);

    return withStorageIntent(ctx, [{ path, op: "revert", message: `Reverted to version ${params.version}` }], async () => {
      // 3. Write it as the new current version
      const s3Result = await ctx.s3.putObject(s3Key, oldContent.body, undefined, contentType);
      const size = oldContent.body.length;
      const contentHash = createHash("sha256").update(oldContent.body).digest("hex");

      // 4. Create version record
      const version = await createVersion(ctx, {
        path,
        s3VersionId: s3Result.versionId ?? "",
        operation: "revert",
        message: `Reverted to version ${params.version}`,
        size,
        etag: s3Result.etag,
        contentType,
        contentHash,
      });

      await indexBytesForSearch(ctx, path, oldContent.body, contentType, page);

      return { version, revertedTo: params.version };
    });
  });
}
