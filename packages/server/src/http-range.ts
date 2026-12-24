import type { ByteRange, DB, GetObjectStreamResult, StorageAdapter } from "@/core";

/**
 * The whole file in one storage call when its row says it holds at most
 * `maxBytes`, else `null`: ask storage for the size, as for any other file. The
 * row can be behind storage, so the read stops one byte past `maxBytes`, and a
 * file that reaches that byte is a `null` too.
 *
 * Throws what the read throws (a missing object included).
 */
export async function readSmallFile(
  db: DB,
  s3: StorageAdapter,
  file: { driveId: string; path: string; key: string },
  maxBytes: number,
): Promise<Uint8Array | null> {
  const row = db.$client
    .query<{ size: number }, [string, string]>("SELECT size FROM files WHERE path = ? AND drive_id = ? AND is_deleted = 0")
    .get(file.path, file.driveId);
  if (!row || row.size > maxBytes) return null;
  try {
    const { body } = await s3.getObject(file.key, undefined, { range: { start: 0, end: maxBytes } });
    return body.length > maxBytes ? null : body;
  } catch (err) {
    // An empty object has no first byte to ask for.
    if (isRangeNotSatisfiable(err)) return null;
    throw err;
  }
}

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
  // The spaces after a number belong to it: with `\s*(\d*)\s*` a run of spaces costs quadratic time.
  const m = header && /^\s*bytes\s*=\s*(?:(\d+)\s*)?-\s*(?:(\d+)\s*)?$/i.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    // `bytes=-n`: the last n bytes.
    const n = Number(m[2]);
    return n === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = !m[2] ? size - 1 : Math.min(Number(m[2]), size - 1);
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

export type RangedRead<T> =
  /** Exactly the bytes of `range`, read from an object of `size` bytes. */
  | { kind: "partial"; result: T; range: ByteRange; size: number }
  /** The range selects nothing in an object of `size` bytes: 416. */
  | { kind: "unsatisfiable"; size: number }
  /** Serve the whole file: no usable range, a read without its total size, or the object kept changing. `size` is the last HEAD. */
  | { kind: "whole"; size: number };

/** End the storage read of a body nobody will read. */
export async function cancelBody(body: GetObjectStreamResult["body"]): Promise<void> {
  if (body instanceof ReadableStream) await body.cancel();
}

/** S3 answers a range that starts past the end with `416 InvalidRange`. */
function isRangeNotSatisfiable(err: any): boolean {
  return err?.name === "InvalidRange" || err?.$metadata?.httpStatusCode === 416;
}

/** The range `header` selects in an object of `size` bytes, cut to `maxBytes`. */
function rangeFor(header: string | undefined, size: number, maxBytes: number): ReturnType<typeof parseRange> {
  const asked = parseRange(header, size);
  if (asked === null || asked === "unsatisfiable") return asked;
  return { start: asked.start, end: Math.min(asked.end, asked.start + maxBytes - 1) };
}

/**
 * HEAD for the size, parse `header` against it, then `read` that range, at most
 * `maxBytes` of it. The HEAD and the read are two calls, so the object can be
 * replaced in between, by a bigger or a smaller one. The read reports the size
 * of the object its bytes came from (`totalSize`), and the header is parsed
 * again against that size: the bytes are served only if they are exactly the
 * range the header selects in that object, so a 206 always names the bytes it
 * holds and their object's size. A read that reports no `totalSize` (S3
 * `Content-Range: bytes 0-1/*`) gets the whole file. Otherwise (or when storage refuses the range
 * with 416) the whole exchange runs again against a fresh HEAD, up to
 * `RANGE_READ_ATTEMPTS` times. An object that keeps changing past that gets
 * the whole file, which is always consistent.
 *
 * Throws what the HEAD or the read throws (a missing object included).
 */
export async function readRange<T extends GetObjectStreamResult>(
  s3: StorageAdapter,
  key: string,
  header: string | undefined,
  read: (range: ByteRange) => Promise<T>,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<RangedRead<T>> {
  let size = 0;
  for (let attempt = 0; attempt < RANGE_READ_ATTEMPTS; attempt++) {
    size = (await s3.headObject(key)).size;
    const range = rangeFor(header, size, maxBytes);
    if (range === null) return { kind: "whole", size };
    if (range === "unsatisfiable") return { kind: "unsatisfiable", size };
    let result: T;
    try {
      result = await read(range);
    } catch (err) {
      if (isRangeNotSatisfiable(err)) continue;
      throw err;
    }
    // A size from any other call (a HEAD before or after) can belong to another
    // version of the object, so a read that does not name its own gets no 206.
    const total = result.totalSize;
    const served = total === undefined ? null : rangeFor(header, total, maxBytes);
    if (
      total !== undefined &&
      served !== null &&
      served !== "unsatisfiable" &&
      served.start === range.start &&
      served.end - served.start + 1 === (result.body instanceof Uint8Array ? result.body.length : result.size)
    ) {
      return { kind: "partial", result, range: served, size: total };
    }
    await cancelBody(result.body);
    if (total === undefined) return { kind: "whole", size };
  }
  return { kind: "whole", size };
}
