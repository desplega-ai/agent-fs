import { ValidationError } from "../errors.js";

/**
 * Centralized path normalization for agent-fs.
 *
 * Two conventions:
 *   - File paths: always start with `/`, no trailing `/`
 *   - Directory prefixes: always start with `/`, always end with `/`
 *   - S3 keys: no leading `/` (stripped by getS3Key)
 */

/** Ensure a file path starts with `/` and has no trailing `/`. */
export function normalizePath(path: string): string {
  let p = path;
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

/**
 * Refuse the drive root as the path of a file. {@link normalizePath} turns `/`
 * and an empty path into `/`, which read ops like `ls` and `tree` pass
 * legitimately, but a file stored there is hidden from `ls` and overwritten by
 * the next file stored there. So ops that create a file check its path.
 * @param path a path returned by {@link normalizePath}
 * @param field the request field the path came from, e.g. `to` for `mv`
 */
export function assertFilePath(path: string, field = "path"): void {
  if (path === "/") {
    throw new ValidationError("Path must name a file, not the drive root", {
      field,
      suggestion: "Give a file name, e.g. /notes.md",
    });
  }
}

/** Ensure a directory prefix starts with `/` and ends with `/`. */
export function normalizePrefix(path: string): string {
  let p = path;
  if (!p.startsWith("/")) p = "/" + p;
  if (!p.endsWith("/")) p += "/";
  return p;
}

/** Escape a literal path prefix for SQL LIKE queries that use backslash as ESCAPE. */
export function likePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (char) => "\\" + char) + "%";
}

/** Ensure a search prefix starts with `/`; keep the rest as given. */
export function withLeadingSlash(path: string): string {
  return path.startsWith("/") ? path : "/" + path;
}

/** Strip leading `/` for S3 key construction. */
export function stripLeadingSlash(path: string): string {
  return path.startsWith("/") ? path.slice(1) : path;
}

/**
 * Refuse a path that could leave the caller's drive.
 *
 * A drive is `<orgId>/drives/<driveId>/` inside one storage namespace, and the
 * local-filesystem backend resolves a key against the whole storage root, so
 * `/../../../<org>/drives/<drive>/x` reaches another tenant's drive. Both
 * storage adapters also refuse such a key, but a share or favorite should be
 * refused before it is stored, not when it is later read.
 *
 * Rejects a `.` or `..` segment on either separator (a backslash is a
 * separator on Windows hosts) and NUL bytes. Names that merely contain dots
 * (`a..b`, `.hidden`, `file..`) are fine. This is deliberately not folded into
 * {@link normalizePath}: validation and canonicalization are separate steps.
 */
export function assertPathInsideDrive(path: string): void {
  if (path.includes("\u0000")) {
    throw new ValidationError("Path must not contain NUL bytes", { field: "path" });
  }
  for (const segment of path.split(/[\\/]/)) {
    if (segment === "." || segment === "..") {
      throw new ValidationError("Path must not contain '.' or '..' segments", {
        field: "path",
        suggestion: "Use the absolute path of the file inside the drive, e.g. /docs/report.pdf",
      });
    }
  }
}
