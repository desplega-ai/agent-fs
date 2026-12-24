import { createHash } from "node:crypto";
import type { OpContext } from "../ops/types.js";
import type { EmbeddingProvider } from "./embeddings/provider.js";
import { toUnitVector } from "./vectors.js";
import { waitForSearch } from "@/storage/cancellation.js";

const MAX_QUERIES = 64;
interface Entry {
  vector: Promise<Float32Array>;
  controller: AbortController;
  readers: number;
}
const entries = new WeakMap<EmbeddingProvider, Map<string, Entry>>();

/** Share local inference until the last reader cancels. Cache only successful results. */
export async function queryVector(
  ctx: OpContext,
  provider: EmbeddingProvider,
  query: string,
): Promise<Float32Array> {
  const { signal } = ctx;
  signal?.throwIfAborted();
  const embed = async (abort?: AbortSignal) =>
    toUnitVector(await provider.embedQuery(query, abort), provider.dimensions);
  if (provider.name !== "embeddinggemma" && provider.name !== "local") {
    return waitForSearch(embed(signal), signal);
  }

  let cache = entries.get(provider);
  if (!cache) {
    cache = new Map();
    entries.set(provider, cache);
  }
  const key = createHash("sha256")
    .update(JSON.stringify([ctx.orgId, ctx.driveId, ctx.userId, query]))
    .digest("hex");
  let entry = cache.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, readers: 0, vector: embed(controller.signal) };
    if (cache.size >= MAX_QUERIES) cache.delete(cache.keys().next().value!);
    cache.set(key, entry);
    entry.vector.catch(() => {
      if (cache.get(key) === entry) cache.delete(key);
    });
  }
  const current = entry;
  current.readers++;
  let released = false;
  const cancel = () => {
    released = true;
    if (--current.readers === 0) {
      if (cache.get(key) === current) cache.delete(key);
      current.controller.abort();
    }
  };
  try {
    return await waitForSearch(current.vector, signal, cancel);
  } finally {
    if (!released) current.readers--;
  }
}
