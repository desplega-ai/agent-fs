import { createHash } from "node:crypto";
import { indexedContent } from "../search/fts.js";
import type { OpContext } from "./types.js";
import { isIndexableMimeType } from "./mime.js";
import { getHeadVersionRow, getS3Key } from "./versioning.js";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Hash and bytes of the object just copied from `from` to `to`, for its version
 * row and search index. The database has both when the copy came back with the
 * etag recorded for `from`: the hash in the version row, the text in the search
 * copy. In every other case the copy is read back from storage.
 *
 * `body` is null when nothing needs it: `needText` is false, or a file of this
 * type has no text.
 */
export async function copiedContent(
  ctx: OpContext,
  params: { from: string; to: string; etag: string | undefined; contentType: string; needText: boolean }
): Promise<{ contentHash: string; body: Uint8Array | null }> {
  const { from, to, etag, contentType, needText } = params;
  const recorded = getHeadVersionRow(ctx, from);
  if (etag && recorded?.contentHash && recorded.etag === etag) {
    const { contentHash } = recorded;
    // The types extractIndexableText (mime.ts) looks into.
    const hasText = isIndexableMimeType(contentType) || /^application\/(pdf|octet-stream)\b/i.test(contentType);
    if (!needText || !hasText) return { contentHash, body: null };
    // The search copy of a PDF or an HTML page is not the file, and one left by a crash can be older: the hash tells.
    const text = indexedContent(ctx.db, { path: from, driveId: ctx.driveId });
    const body = text === null ? null : new TextEncoder().encode(text);
    if (body && sha256(body) === contentHash) return { contentHash, body };
  }
  const { body } = await ctx.s3.getObject(getS3Key(ctx.orgId, ctx.driveId, to));
  return { contentHash: sha256(body), body };
}
