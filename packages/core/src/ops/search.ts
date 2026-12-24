import type { OpContext } from "./types.js";
import { runFtsRanking, runFtsSnippets, type RankedFtsMatch } from "../search/fts-worker.js";
import { findVectorCandidates } from "../search/vector-candidates.js";
import { queryVector } from "../search/query-vector.js";
import { similarityFromDistance } from "../search/vectors.js";
import type { ChunkKind } from "../search/pipeline.js";

// Cosine floor calibrated on EmbeddingGemma 2, the only provider that stores image vectors.
// Relevant p10: 0.702, unrelated p90: 0.648. Keeps 19/20 relevant pairs.
const MIN_IMAGE_BOOST_SIMILARITY = 0.69;

export interface SearchParams {
  query: string;
  limit?: number;
}

export interface SearchResultItem {
  path: string;
  score: number;
  snippet: string;
  page?: number;
  kind?: ChunkKind;
  author?: string;
  modifiedAt?: Date;
}

export interface SearchResult {
  results: SearchResultItem[];
  hint?: string;
  /** Server time for the whole search, in milliseconds. */
  tookMs: number;
}

/**
 * Hybrid search combining vector (semantic) and FTS5 (keyword) results
 * using Reciprocal Rank Fusion (RRF).
 */
export async function search(
  ctx: OpContext,
  params: SearchParams
): Promise<SearchResult> {
  const started = performance.now();
  const limit = params.limit ?? 10;
  const provider = ctx.embeddingProvider;
  // The default limit 10 times 3 preserves today's pool. Limits up to 30 share the same order.
  const MIN_CANDIDATE_POOL = 30;
  const pool = Math.max(limit, MIN_CANDIDATE_POOL);

  // Run vector search and FTS in parallel
  const [vecResults, ftsResults] = await Promise.all([
    provider ? vectorSearch(ctx, params.query, pool) : [],
    keywordSearch(ctx, params.query, pool),
  ]);

  if (vecResults.length === 0 && ftsResults.length === 0) {
    return {
      results: [],
      hint: provider
        ? `No results found for "${params.query}".`
        : "No embedding provider configured. Set OPENAI_API_KEY, GEMINI_API_KEY, or enable local embeddings for semantic search. Showing keyword results only.",
      tookMs: elapsedMs(started),
    };
  }

  // Reciprocal Rank Fusion (k=60 is the standard constant)
  const K = 60;
  const merged = new Map<
    string,
    { score: number; snippet: string; ftsHit?: boolean; similarity?: number; page?: number; kind?: ChunkKind; author?: string; modifiedAt?: Date }
  >();

  // Score vector results by rank position
  for (let rank = 0; rank < vecResults.length; rank++) {
    const item = vecResults[rank];
    const rrfScore = 1 / (K + rank + 1);
    const existing = merged.get(item.path);
    if (existing) {
      existing.score += rrfScore;
    } else {
      merged.set(item.path, {
        score: rrfScore,
        snippet: item.snippet,
        similarity: item.similarity,
        page: item.page,
        kind: item.kind,
        author: item.author,
        modifiedAt: item.modifiedAt,
      });
    }
  }

  // Score FTS results by rank position
  for (let rank = 0; rank < ftsResults.length; rank++) {
    const item = ftsResults[rank];
    const rrfScore = 1 / (K + rank + 1);
    const existing = merged.get(item.path);
    if (existing) {
      existing.score += rrfScore;
      existing.ftsHit = true;
      // Prefer FTS snippet (has keyword highlighting)
      if (item.snippet && existing.kind !== "image") {
        existing.snippet = item.snippet;
      }
    } else {
      merged.set(item.path, {
        score: rrfScore,
        snippet: item.snippet ?? "",
        kind: "text",
        ftsHit: true,
      });
    }
  }

  // Count a sufficiently similar image's vector rank for both lists when FTS misses.
  if (provider) {
    for (const data of merged.values()) {
      if (data.kind === "image" && !data.ftsHit && (data.similarity ?? 0) >= MIN_IMAGE_BOOST_SIMILARITY) data.score *= 2;
    }
  }

  // Sort by combined RRF score, take top N. The raw sum is at most
  // lists / (K + 1), about 0.033, so it is scaled to 0..1: 1 means first in
  // every list that can match the file.
  const maxScore = (provider ? 2 : 1) / (K + 1);
  const top = Array.from(merged.entries())
    .sort(([, a], [, b]) => b.score - a.score)
    .slice(0, limit);
  await addKeywordSnippets(ctx, params.query, ftsResults, new Map(top));

  const results: SearchResultItem[] = top
    .map(([path, data]) => ({
      path,
      score: data.score / maxScore,
      snippet: data.snippet,
      page: data.page,
      kind: data.kind,
      author: data.author,
      modifiedAt: data.modifiedAt,
    }));

  return {
    results,
    hint: !provider
      ? "Results are keyword-only. Enable embeddings for better semantic matching."
      : undefined,
    tookMs: elapsedMs(started),
  };
}

function elapsedMs(started: number): number {
  return Math.round(performance.now() - started);
}

// --- Internal helpers ---

interface RankedItem {
  path: string;
  snippet: string;
  page?: number;
  kind?: ChunkKind;
  author?: string;
  modifiedAt?: Date;
}

async function vectorSearch(
  ctx: OpContext,
  query: string,
  limit: number
): Promise<(RankedItem & { similarity: number })[]> {
  const provider = ctx.embeddingProvider!;
  const queryVec = await queryVector(ctx, provider, query);

  return (await findVectorCandidates(ctx.db, ctx.driveId, queryVec, limit, ctx.signal)).map(
    (candidate) => ({
      path: candidate.path,
      similarity: similarityFromDistance(candidate.distance),
      snippet: candidate.snippet,
      page: candidate.page,
      kind: candidate.kind,
      author: candidate.author,
      modifiedAt: candidate.modifiedAt,
    })
  );
}

/** Convert natural language query to FTS5 OR'd quoted terms. */
function keywordPattern(query: string): string {
  return query
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" OR ");
}

async function keywordSearch(
  ctx: OpContext,
  query: string,
  limit: number
): Promise<RankedFtsMatch[]> {
  const pattern = keywordPattern(query);
  if (!pattern) return [];

  try {
    return (await runFtsRanking(ctx.db, { pattern, driveId: ctx.driveId }, ctx.signal)).slice(0, limit);
  } catch {
    ctx.signal?.throwIfAborted();
    // FTS5 MATCH can fail with certain query syntax; fall back to empty
    return [];
  }
}

/** Fills in the keyword snippet of each returned file that the worker only ranked. */
async function addKeywordSnippets(
  ctx: OpContext,
  query: string,
  matches: RankedFtsMatch[],
  returned: Map<string, { snippet: string; kind?: ChunkKind }>
): Promise<void> {
  const paths = matches
    .filter((m) => m.snippet === undefined && returned.has(m.path) && returned.get(m.path)!.kind !== "image")
    .map((m) => m.path);
  if (paths.length === 0) return;
  try {
    const snippets = await runFtsSnippets(ctx.db, { pattern: keywordPattern(query), driveId: ctx.driveId, paths }, ctx.signal);
    paths.forEach((path, i) => {
      // Prefer FTS snippet (has keyword highlighting)
      if (snippets[i]) returned.get(path)!.snippet = snippets[i];
    });
  } catch {
    ctx.signal?.throwIfAborted();
    // The results still stand with the vector snippet.
  }
}
