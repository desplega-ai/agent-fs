import { createHash } from "node:crypto";
import type { OpContext } from "../ops/types.js";
import type { EmbeddingProvider } from "./embeddings/provider.js";
import { toUnitVector } from "./vectors.js";

const MAX_QUERIES = 64;
const entries = new WeakMap<EmbeddingProvider, Map<string, Promise<Float32Array>>>();

/**
 * A local model produces the same vector until its provider is replaced.
 * Share both pending and completed work between search and vec-search.
 * Keep only a digest of the input and never cache files or snippets here.
 */
export async function queryVector(
  ctx: OpContext,
  provider: EmbeddingProvider,
  query: string,
): Promise<Float32Array> {
  const embed = async () => toUnitVector(await provider.embedQuery(query), provider.dimensions);
  if (provider.name !== "embeddinggemma" && provider.name !== "local") return embed();

  let cache = entries.get(provider);
  if (!cache) {
    cache = new Map();
    entries.set(provider, cache);
  }
  const key = createHash("sha256")
    .update(JSON.stringify([ctx.orgId, ctx.driveId, ctx.userId, query]))
    .digest("hex");
  const hit = cache.get(key);
  if (hit) return hit;

  const pending = embed();
  if (cache.size >= MAX_QUERIES) cache.delete(cache.keys().next().value!);
  cache.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}
