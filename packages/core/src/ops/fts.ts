import type { OpContext } from "./types.js";
import type { KeywordHit } from "@/storage";
import { withLeadingSlash } from "./paths.js";
import { ValidationError } from "../errors.js";

export interface FtsParams {
  pattern: string;
  path?: string;
}

export interface FtsOpMatch {
  path: string;
  snippet: string;
  rank: number;
}

export interface FtsResult {
  matches: FtsOpMatch[];
  hint?: string;
  /** Server time for the query, in milliseconds. */
  tookMs: number;
}

export async function fts(
  ctx: OpContext,
  params: FtsParams
): Promise<FtsResult> {
  const started = performance.now();
  let results: KeywordHit[];
  try {
    results = await ctx.db.search.keywordSearch({
      pattern: params.pattern,
      driveId: ctx.driveId,
      pathPrefix: params.path ? withLeadingSlash(params.path) : undefined,
    }, ctx.signal);
  } catch (err) {
    // An invalid FTS5 MATCH expression is a caller error, not a server
    // fault: SQLite throws a plain error that the server would map to a
    // 500, so convert it to a ValidationError on the pattern field.
    const message = err instanceof Error ? err.message : String(err);
    if (
      message.startsWith("fts5: syntax error") ||
      message === "unterminated string" ||
      message.startsWith("no such column: ")
    ) {
      throw new ValidationError(`Invalid FTS5 pattern: ${message}`, {
        field: "pattern",
        suggestion:
          "Wrap the text in double quotes for a literal phrase, or use grep for a plain substring",
      });
    }
    throw err;
  }

  const matches = results.map((r) => ({
    path: r.path,
    snippet: r.snippet,
    rank: r.rank,
  }));

  if (matches.length === 0) {
    return {
      matches,
      hint: `No exact token matches for "${params.pattern}". Try 'search' for semantic/fuzzy matching.`,
      tookMs: Math.round(performance.now() - started),
    };
  }

  return { matches, tookMs: Math.round(performance.now() - started) };
}
