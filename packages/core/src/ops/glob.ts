import { eq, and, gte, lt, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, GlobParams, GlobResult, GlobMatch } from "./types.js";
import { getS3Key } from "./versioning.js";
import { normalizePrefix } from "./paths.js";
import { getCachedDriveListing } from "./glob-cache.js";

/** Steps of the matcher (path length times pattern length) per turn of the event loop. */
const STEPS_PER_TURN = 2_000_000;

/**
 * Compile a glob pattern into a path matcher.
 * Supports: `*` (any chars except /), `?` (single char except /), `**` (any chars including /)
 */
function globToMatcher(pattern: string): (path: string) => boolean {
  const tokens: string[] = [];
  for (let i = 0; i < pattern.length; ) {
    if (pattern.startsWith("**", i)) {
      tokens.push("**");
      i += 2;
      // Skip trailing / after **
      if (pattern[i] === "/") i++;
    } else {
      tokens.push(pattern[i]);
      i++;
    }
    // "**" next to another wildcard already matches all that both match.
    const [a, b] = tokens.slice(-2);
    if ((a === "**" && (b === "**" || b === "*")) || (a === "*" && b === "**")) tokens.splice(-2, 2, "**");
  }
  const minLength = tokens.filter((t) => t !== "*" && t !== "**").length;

  // Track every pattern position at once instead of compiling a RegExp: a
  // backtracking regex grows with path length to the power of the wildcard
  // count, this stays path length times pattern length.
  // live[j]: tokens[0..j) match the path read so far.
  return (path) => {
    if (path.length < minLength) return false;
    let live = new Uint8Array(tokens.length + 1);
    let next = new Uint8Array(tokens.length + 1);
    live[0] = 1;
    for (let j = 0; j < tokens.length && (tokens[j] === "*" || tokens[j] === "**"); j++) live[j + 1] = 1;

    for (let i = 0; i < path.length; i++) {
      const ch = path[i];
      next.fill(0);
      let alive = false;
      for (let j = 1; j <= tokens.length; j++) {
        const t = tokens[j - 1];
        const ok =
          t === "**" ? next[j - 1] || live[j]
          : t === "*" ? next[j - 1] || (live[j] && ch !== "/")
          : t === "?" ? live[j - 1] && ch !== "/"
          : live[j - 1] && ch === t;
        if (ok) {
          next[j] = 1;
          alive = true;
        }
      }
      if (!alive) return false;
      [live, next] = [next, live];
    }
    return live[tokens.length] === 1;
  };
}

export async function glob(
  ctx: OpContext,
  params: GlobParams
): Promise<GlobResult> {
  const prefix = params.path
    ? normalizePrefix(params.path)
    : "/";
  const s3Prefix = getS3Key(ctx.orgId, ctx.driveId, prefix);

  // List all objects recursively (no delimiter)
  const { objects } = await getCachedDriveListing(
    ctx.orgId,
    ctx.driveId,
    prefix,
    (abortSignal) => ctx.s3.listObjects(s3Prefix, { abortSignal }),
    ctx.signal,
  );

  const isMatch = globToMatcher(params.pattern);
  const matches: GlobMatch[] = [];
  let steps = 0;
  for (const obj of objects) {
    const relativePath = obj.key.slice(s3Prefix.length);
    steps += relativePath.length * params.pattern.length;
    if (steps > STEPS_PER_TURN) {
      steps = 0;
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!relativePath || relativePath.endsWith("/") || !isMatch(relativePath)) continue;
    matches.push({ path: prefix + relativePath, size: obj.size, modifiedAt: obj.lastModified });
  }

  // Take size and date from SQLite where it has the file. A few matches are looked
  // up one by one. Many matches read the folder's index range, up to its last "/"
  // bumped to "0": a row costs less there than a lookup.
  const { path } = schema.files;
  const byPath = new Map(matches.map((match) => [match.path, match]));
  const fewMatches = matches.length * 4 < objects.length;
  const dbFiles = ctx.db
    .select({ path, size: schema.files.size, modifiedAt: schema.files.modifiedAt })
    .from(schema.files)
    .where(
      and(
        eq(schema.files.driveId, ctx.driveId),
        eq(schema.files.isDeleted, false),
        fewMatches
          ? sql`${path} IN (SELECT value FROM json_each(${JSON.stringify([...byPath.keys()])}))`
          : and(gte(path, prefix), lt(path, prefix.slice(0, -1) + "0"))
      )
    )
    .all();
  for (const file of dbFiles) {
    const match = byPath.get(file.path);
    if (match) Object.assign(match, file);
  }

  return { matches };
}
