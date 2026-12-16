import type { ByteRange } from "@/core";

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

export const contentRange = (range: ByteRange, size: number) => `bytes ${range.start}-${range.end}/${size}`;

/** 416 headers: the total size, so the client can retry inside it. */
export const unsatisfiableHeaders = (size: number) => ({ "Content-Range": `bytes */${size}`, "Accept-Ranges": "bytes" });
