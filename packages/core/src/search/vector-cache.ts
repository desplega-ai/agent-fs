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

/**
 * The unit vector of each chunk of a file. A new version of a file repeats most
 * chunks of the last one, so only text that is not in the cache goes to the provider.
 */
export async function embedChunks(
  provider: EmbeddingProvider,
  file: { path: string; driveId: string },
  texts: string[]
): Promise<Float32Array[]> {
  const title = basename(file.path);
  const cache = caches.get(provider) ?? new Map<string, Float32Array>();
  caches.set(provider, cache);

  // The drive is in the key so that timing never tells one user what another user stored.
  const keys = texts.map((text) =>
    createHash("sha256").update(JSON.stringify([file.driveId, title, text])).digest("base64")
  );
  const vectors = new Map<string, Float32Array>();
  const missing = new Map<string, string>();
  keys.forEach((key, i) => {
    const cached = cache.get(key);
    if (cached) vectors.set(key, cached);
    else missing.set(key, texts[i]);
  });

  if (missing.size > 0) {
    const embedded = await provider.embedDocuments([...missing.values()], { title });
    if (embedded.length !== missing.size) {
      throw new EmbeddingProviderError(
        `Embedding provider returned ${embedded.length} vectors for ${missing.size} chunks`
      );
    }
    [...missing.keys()].forEach((key, i) => vectors.set(key, toUnitVector(embedded[i], provider.dimensions)));
  }

  // A Map keeps insertion order, so the first key is the one used longest ago.
  for (const [key, vector] of vectors) {
    cache.delete(key);
    cache.set(key, vector);
  }
  for (const key of cache.keys()) {
    if (cache.size <= MAX_CACHED_VECTORS) break;
    cache.delete(key);
  }
  return keys.map((key) => vectors.get(key)!);
}
