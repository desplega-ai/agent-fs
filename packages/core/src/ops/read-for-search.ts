import { createHash } from "node:crypto";
import type { StorageAdapter } from "../storage/adapter.js";
import { detectMimeType, isIndexableMimeType } from "./mime.js";

/** The types extractIndexableText (mime.ts) looks into. */
export const mayHoldText = (contentType: string) =>
  isIndexableMimeType(contentType) || /^application\/(pdf|octet-stream)\b/i.test(contentType);

/**
 * Read a stored object for its search index, and with `hash` for its version
 * row. `body` is null when the file has no text: a video or an archive passes
 * by in pieces, whatever its size. Without `hash` the read stops there, so
 * `size` and `contentHash` then say nothing about the file.
 */
export async function readForSearch(
  s3: StorageAdapter,
  key: string,
  opts: { contentType?: string; hash?: boolean } = {}
) {
  const { body: source, ...stored } = await s3.getObjectStream(key, undefined, { prompt: true });
  const contentType = opts.contentType ?? stored.contentType ?? detectMimeType(key);
  const hash = opts.hash ? createHash("sha256") : null;
  // Text has to be valid UTF-8, which a binary file under a text or unknown type fails early.
  const utf8 = /^application\/pdf\b/i.test(contentType) ? null : new TextDecoder("utf-8", { fatal: true });
  let kept: Uint8Array[] | null = mayHoldText(contentType) ? [] : null;
  let size = 0;
  for await (const chunk of (source instanceof Uint8Array ? [source] : source) as AsyncIterable<Uint8Array>) {
    // As in looksLikeTextBytes (mime.ts): a disk image is not text, though a NUL is valid UTF-8.
    if (contentType === "application/octet-stream" && chunk.includes(0)) kept = null;
    if (kept) {
      try {
        utf8?.decode(chunk, { stream: true });
        kept.push(chunk);
      } catch {
        kept = null;
      }
    }
    if (!kept && !hash) break;
    hash?.update(chunk);
    size += chunk.length;
  }
  return {
    ...stored,
    contentType,
    size,
    contentHash: hash?.digest("hex") ?? "",
    body: kept && Bun.concatArrayBuffers(kept, Infinity, true),
  };
}
