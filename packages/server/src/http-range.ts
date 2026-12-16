import type { ByteRange, GetObjectResult, StorageAdapter } from "@/core";

/**
 * Parses an RFC 9110 `Range` header against an object of `size` bytes.
 *
 * - `null`: no header, or one we ignore and answer with the whole file (another
 *   unit, several ranges, garbage). RFC 9110 lets a server ignore any `Range`.
 * - `"unsatisfiable"`: a single `bytes=` range that selects nothing (start past
 *   the end, start after end, a zero suffix, any range of an empty file): 416.
 * - a range: the inclusive bytes to send in a 206, `end` clamped to the last byte.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  const m = header && /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    // `bytes=-n`: the last n bytes.
    const n = Number(m[2]);
    return n === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start >= size || start > end ? "unsatisfiable" : { start, end };
}

/**
 * The `Range` header to act on, or `undefined` to serve the whole file.
 *
 * An `If-Range` asks for the range only if the file still matches a validator
 * the client holds. We never verify it: the head version row and the stored
 * bytes are not read atomically, so a match could still pair old and new
 * bytes. RFC 9110 §13.1.5 and §14.2 let a server ignore `Range`, and a whole
 * `200` is always correct, so any `If-Range` means the whole file.
 */
export function rangeToServe(headers: { header(name: string): string | undefined }): string | undefined {
  return headers.header("If-Range") === undefined ? headers.header("Range") : undefined;
}

export const contentRange = (range: ByteRange, size: number) => `bytes ${range.start}-${range.end}/${size}`;

/** 416 headers: the total size, so the client can retry inside it. */
export const unsatisfiableHeaders = (size: number) => ({ "Content-Range": `bytes */${size}`, "Accept-Ranges": "bytes" });

/** HEAD + ranged GET pairs one request may make while the object keeps shrinking under it. */
export const RANGE_READ_ATTEMPTS = 3;

export type RangedRead =
  /** Exactly the bytes of `range`, read from an object of `size` bytes. */
  | { kind: "partial"; result: GetObjectResult; range: ByteRange; size: number }
  /** The range selects nothing in an object of `size` bytes: 416. */
  | { kind: "unsatisfiable"; size: number }
  /** Serve the whole file: no usable range, or the object kept changing. `size` is the last HEAD. */
  | { kind: "whole"; size: number };

/** S3 answers a range that starts past the end with `416 InvalidRange`. */
function isRangeNotSatisfiable(err: any): boolean {
  return err?.name === "InvalidRange" || err?.$metadata?.httpStatusCode === 416;
}

/**
 * HEAD for the size, parse `header` against it, then read that range, at most
 * `maxBytes` of it. The HEAD and the read are two calls, so the object can
 * shrink in between: the read then comes back short (or storage refuses it with
 * 416) and its bytes no longer match the size. Then the same header is parsed
 * again against a fresh HEAD, up to `RANGE_READ_ATTEMPTS` times, so a 206 always
 * names the bytes it holds and a 416 names the current size. An object that
 * keeps changing past that gets the whole file, which is always consistent.
 *
 * Throws what the HEAD or the read throws (a missing object included).
 */
export async function readRange(
  s3: StorageAdapter,
  key: string,
  header: string | undefined,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<RangedRead> {
  let size = 0;
  for (let attempt = 0; attempt < RANGE_READ_ATTEMPTS; attempt++) {
    size = (await s3.headObject(key)).size;
    const asked = parseRange(header, size);
    if (asked === null) return { kind: "whole", size };
    if (asked === "unsatisfiable") return { kind: "unsatisfiable", size };
    const range = { start: asked.start, end: Math.min(asked.end, asked.start + maxBytes - 1) };
    let result: GetObjectResult;
    try {
      result = await s3.getObject(key, undefined, { range });
    } catch (err) {
      if (isRangeNotSatisfiable(err)) continue;
      throw err;
    }
    if (result.body.length === range.end - range.start + 1) return { kind: "partial", result, range, size };
  }
  return { kind: "whole", size };
}
