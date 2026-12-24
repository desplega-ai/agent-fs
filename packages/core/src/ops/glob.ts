import type { OpContext, GlobParams, GlobResult } from "./types.js";
import { liveFiles } from "./live-files.js";
import { normalizePrefix } from "./paths.js";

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
  }

  // Track every pattern position at once instead of compiling a RegExp: a
  // backtracking regex grows with path length to the power of the wildcard
  // count, this stays path length times pattern length.
  // live[j]: tokens[0..j) match the path read so far.
  return (path) => {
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
  const prefix = normalizePrefix(params.path ?? "/");
  const isMatch = globToMatcher(params.pattern);
  const files = await liveFiles(ctx, prefix);
  return {
    matches: files
      .filter(({ path }) => !path.endsWith("/") && isMatch(path.slice(prefix.length)))
      .map(({ path, size, modifiedAt }) => ({ path, size, modifiedAt })),
  };
}
