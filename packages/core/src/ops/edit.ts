import { createHash } from "node:crypto";
import type { OpContext, EditParams, EditResult } from "./types.js";
import {
  getS3Key,
  assertExpectedVersion,
  assertDriveBudget,
} from "./versioning.js";
import { NotFoundError, EditConflictError } from "../errors.js";
import { detectMimeType, htmlPageText } from "./mime.js";
import { createIndexedVersion } from "./search-index.js";
import { normalizePath } from "./paths.js";
import { withPathLock } from "./path-lock.js";
import { withStorageIntent } from "./storage-intent.js";

/**
 * Count `search` in `text`, and replace it when it is there exactly once.
 *
 * It searches bytes, because `Buffer.indexOf` is linear. `split`, `replace` and
 * `indexOf` of a string compare the whole `search` at every position where its
 * ends match: 1.4 s for a search of 50 KB in 100 KB of repeated text.
 */
export function replaceOnce(text: string, search: string, replacement: string): { occurrences: number; replaced: string } {
  const bytes = Buffer.from(text);
  const needle = Buffer.from(search);
  // Half an emoji is never in a UTF-8 file, but it is encoded as U+FFFD, which can be.
  if (search === "" || needle.toString() !== search) return { occurrences: 0, replaced: text };
  let occurrences = 0;
  let start = -1;
  for (let i = bytes.indexOf(needle); i !== -1; i = bytes.indexOf(needle, i + needle.length)) {
    if (occurrences++ === 0) start = i;
  }
  if (occurrences !== 1) return { occurrences, replaced: text };
  const replaced = bytes.toString("utf8", 0, start) + replacement + bytes.toString("utf8", start + needle.length);
  return { occurrences, replaced };
}

export async function edit(
  ctx: OpContext,
  params: EditParams
): Promise<EditResult> {
  const path = normalizePath(params.path);
  const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);

  return withPathLock(ctx.driveId, [path], async () => {
    // Optimistic concurrency: check head version matches expectedVersion
    // before any S3 mutation (avoids edit-on-stale-read).
    if (params.expectedVersion !== undefined) {
      await assertExpectedVersion(ctx, path, params.expectedVersion);
    }

    // 1. Get current content
    let body: Uint8Array;
    try {
      const result = await ctx.s3.getObject(s3Key);
      body = result.body;
    } catch (err: any) {
      if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) {
        throw new NotFoundError(`File not found: ${path}`, {
          path,
        });
      }
      throw err;
    }

    const content = new TextDecoder().decode(body);

    // 2. Verify old_string exists exactly once
    const { occurrences, replaced: newContent } = replaceOnce(content, params.old_string, params.new_string);
    if (occurrences === 0) {
      throw new EditConflictError(
        `old_string not found in ${path}`,
        {
          path,
          suggestion: "Verify the exact text you want to replace",
        }
      );
    }
    if (occurrences > 1) {
      throw new EditConflictError(
        `old_string found ${occurrences} times in ${path}, expected exactly 1`,
        {
          path,
          suggestion: "Provide more surrounding context to make the match unique",
        }
      );
    }

    // 3. Replace and write back
    const size = Buffer.byteLength(newContent);
    const contentType = detectMimeType(path);
    const contentHash = createHash("sha256").update(newContent).digest("hex");
    const page = await htmlPageText(newContent, contentType);

    await assertDriveBudget(ctx, size, [path]);
    return withStorageIntent(ctx, [{ path, op: "edit", message: params.message }], async (settle) => {
      const s3Result = await ctx.s3.putObject(s3Key, newContent, undefined, contentType);

      // 4. Create version with diff summary
      const diffSummary = JSON.stringify({
        old: params.old_string,
        new: params.new_string,
      });

      const version = await createIndexedVersion(ctx, {
        path,
        s3VersionId: s3Result.versionId ?? "",
        operation: "edit",
        message: params.message,
        diffSummary,
        size,
        etag: s3Result.etag,
        contentType,
        contentHash,
      }, newContent, settle, page);

      return { version, path, changes: 1 };
    });
  });
}
