import { createHash } from "node:crypto";
import { basename } from "node:path";
import { EmbeddingProviderError } from "../errors.js";
import type { EmbeddingProvider } from "./embeddings/provider.js";
import { toUnitVector } from "./vectors.js";

/**
 * About 4.4 KB each in the heap, so at most 18 MB.
 * shortcut: a restart empties the cache, store the format of each chunk in the database when that costs too much.
 */
const MAX_CACHED_VECTORS = 4096;
const caches = new WeakMap<EmbeddingProvider, Map<string, Float32Array>>();

function remember(cache: Map<string, Float32Array>, key: string, vector: Float32Array): void {
  // A Map keeps insertion order, so the first key is the one used longest ago.
  cache.delete(key);
  cache.set(key, vector);
  if (cache.size > MAX_CACHED_VECTORS) cache.delete(cache.keys().next().value!);
}

/**
 * The unit vector of each chunk of a file. A new version of a file repeats most
 * chunks of the last one, so only text that is not in the cache goes to the provider,
 * in batches of `provider.batchSize`. `nextBatch` runs before every batch but the
 * first, with the index of its first chunk. When it returns `false`, the result
 * is `null` and the vectors made so far stay in the cache.
 */
export async function embedChunks(
  provider: EmbeddingProvider,
  file: { path: string; driveId: string },
  texts: string[],
  nextBatch?: (index: number) => Promise<boolean>
): Promise<Float32Array[] | null> {
  const title = basename(file.path);
  const cache = caches.get(provider) ?? new Map<string, Float32Array>();
  caches.set(provider, cache);

  // The drive is in the key so that timing never tells one user what another user stored.
  const keys = texts.map((text) =>
    createHash("sha256").update(JSON.stringify([file.driveId, title, text])).digest("base64")
  );
  const vectors = new Map<string, Float32Array>();
  /** Cache key to the first chunk with that text. */
  const missing = new Map<string, number>();
  keys.forEach((key, i) => {
    const cached = cache.get(key);
    if (cached) {
      vectors.set(key, cached);
      remember(cache, key, cached);
    } else if (!missing.has(key)) {
      missing.set(key, i);
    }
  });

  const todo = [...missing];
  const batchSize = provider.batchSize ?? todo.length;
  for (let i = 0; i < todo.length; i += batchSize) {
    if (i > 0 && nextBatch && !(await nextBatch(todo[i][1]))) return null;
    const batch = todo.slice(i, i + batchSize);
    const embedded = await provider.embedDocuments(batch.map(([, index]) => texts[index]), { title });
    if (embedded.length !== batch.length) {
      throw new EmbeddingProviderError(
        `Embedding provider returned ${embedded.length} vectors for ${batch.length} chunks`
      );
    }
    batch.forEach(([key], j) => {
      const vector = toUnitVector(embedded[j], provider.dimensions);
      vectors.set(key, vector);
      remember(cache, key, vector);
    });
  }
  return keys.map((key) => vectors.get(key)!);
}
