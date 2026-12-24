import { createHash } from "node:crypto";
import { getMaxUploadBytes } from "../config.js";
import type { OpContext, WriteParams, WriteRawParams, WriteResult } from "./types.js";
import {
  getS3Key,
  assertExpectedVersion,
  getHeadContentHash,
  createVersion,
  assertDriveBudget,
} from "./versioning.js";
import { detectMimeType, htmlPageText, indexableTextOf } from "./mime.js";
import { ValidationError } from "../errors.js";
import { requireDriveRole } from "../identity/rbac.js";
import { recordOp } from "../telemetry.js";
import { setActiveSpanAttributes, withSpan } from "../otel.js";
import { indexBytesForSearch, indexContentForSearch } from "./search-index.js";
import { normalizePath } from "./paths.js";
import { findMissingLinkTargets } from "./md-links.js";
import { withPathLock } from "./path-lock.js";
import { answerWithin } from "./answer-within.js";
import { hasStorageIntent, withStorageIntent } from "./storage-intent.js";

/** Max file size: 10 MB. Protects SQLite FTS indexing and embedding costs. */
const MAX_FILE_SIZE = 10 * 1024 * 1024;

export async function write(
  ctx: OpContext,
  params: WriteParams
): Promise<WriteResult> {
  const bytes = new TextEncoder().encode(params.content);
  return writeInternal(
    ctx,
    { ...params, bytes, indexableText: params.content },
    { maxSize: MAX_FILE_SIZE }
  );
}

/**
 * Internal binary write path used by `PUT /raw` and the FUSE mount. Accepts
 * up to AGENT_FS_MAX_UPLOAD_BYTES (default 100 MiB), unlike the JSON 10 MiB cap. Bytes
 * are stored unchanged. Search indexes UTF-8 text and extracted PDF text.
 *
 * RBAC: callers reach this directly (not via `dispatchOp`), so the
 * editor-or-better requirement that `dispatchOp` enforces for the JSON
 * `write` op is enforced here instead. The JSON path calls `write()` /
 * `writeInternal()` and is checked once by the dispatcher — no double check.
 */
export async function writeRaw(
  ctx: OpContext,
  params: WriteRawParams
): Promise<WriteResult> {
  requireDriveRole(ctx.db, {
    userId: ctx.userId,
    driveId: ctx.driveId,
    requiredRole: "editor",
  });
  setActiveSpanAttributes({ "agentfs.op": "write-raw" });
  const result = await withSpan(
    "op write-raw",
    () => answerWithin(writeInternal(ctx, params, { maxSize: getMaxUploadBytes() }), params.bytes.byteLength),
    { attributes: { "agentfs.op": "write-raw" } }
  );
  recordOp("write-raw");
  return result;
}

async function writeInternal(
  ctx: OpContext,
  params: WriteRawParams & { indexableText?: string },
  opts: { maxSize: number }
): Promise<WriteResult> {
  const path = normalizePath(params.path);
  const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);
  const bytes = params.bytes;
  const size = bytes.byteLength;

  // Content size limit — applies to all paths (HTTP, MCP, embedded)
  if (size > opts.maxSize) {
    const limitMb = String(opts.maxSize / 1024 / 1024);
    throw new ValidationError(
      `File size ${(size / 1024 / 1024).toFixed(1)}MB exceeds the ${limitMb}MB limit`,
      { field: "content", suggestion: "Split large files into smaller chunks" }
    );
  }

  // Compute SHA-256 once. Used for both dedup short-circuit and the
  // persisted content_hash on the version row.
  const contentHash = createHash("sha256")
    .update(bytes)
    .digest("hex");

  return withPathLock(ctx.driveId, [path], async () => {
    // Optimistic concurrency check — and dedup short-circuit.
    if (params.expectedVersion !== undefined) {
      const currentVersion = await assertExpectedVersion(
        ctx,
        path,
        params.expectedVersion
      );

      // Dedup short-circuit: hash matches head AND expectedVersion matches.
      // No S3 PUT, no createVersion, no FTS5/embedding work, no mtime bump.
      // The server is the source of truth for hash, so this safely handles
      // FUSE-driven `touch`/idempotent-rewrite traffic.
      // An open storage intent means an earlier op may have replaced the stored
      // bytes: the sweep would then record those over this write, so store it.
      if (currentVersion > 0) {
        const headHash = await getHeadContentHash(ctx, path);
        if (headHash !== null && headHash === contentHash && !hasStorageIntent(ctx, path)) {
          return withLinkWarnings(ctx, params, {
            version: currentVersion,
            path,
            size,
            contentHash,
            deduped: true,
          });
        }
      }
    }

    const contentType = detectMimeType(path);
    const text = params.indexableText === undefined ? undefined : await indexableTextOf(params.indexableText, contentType);
    const page = text === undefined ? await htmlPageText(bytes, contentType) : undefined;
    assertDriveBudget(ctx, size, [path]);

    return withStorageIntent(ctx, [{ path, op: "write", message: params.message }], async () => {
      // 1. Write to S3
      const s3Result = await ctx.s3.putObject(s3Key, bytes, undefined, contentType);

      // 2. Create version record
      const version = await createVersion(ctx, {
        path,
        s3VersionId: s3Result.versionId ?? "",
        operation: "write",
        message: params.message,
        size,
        etag: s3Result.etag,
        contentType,
        contentHash,
      });

      if (text !== undefined) {
        await indexContentForSearch(ctx, path, text);
      } else {
        await indexBytesForSearch(ctx, path, bytes, contentType, page);
      }

      return withLinkWarnings(ctx, params, { version, path, size, contentHash, deduped: false });
    });
  });
}

/**
 * Adds `warnings` for markdown links whose target is missing from the drive.
 * Runs after the write so a link to the file itself resolves. The field is
 * omitted when there is nothing to report.
 */
function withLinkWarnings(
  ctx: OpContext,
  params: WriteRawParams & { indexableText?: string },
  result: WriteResult
): WriteResult {
  if (detectMimeType(result.path) !== "text/markdown") return result;
  let text = params.indexableText;
  if (text === undefined) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(params.bytes);
    } catch {
      return result;
    }
  }
  const warnings = findMissingLinkTargets(ctx, result.path, text);
  return warnings.length > 0 ? { ...result, warnings } : result;
}
