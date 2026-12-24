// Loaded with `bun --preload` into the daemon under test, so the benchmark can
// count and slow down storage calls on any git ref without touching its source.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const latencyMs = Number(process.env.BENCH_STORAGE_LATENCY_MS ?? 0);
const calls: Record<string, number> = {};
const insideCall = new AsyncLocalStorage<boolean>();

const { LocalStorageAdapter } = await import(
  join(process.env.BENCH_TREE!, "packages/core/src/storage/local-adapter.ts")
);
const proto = LocalStorageAdapter.prototype;
for (const name of Object.getOwnPropertyNames(proto)) {
  const method = Object.getOwnPropertyDescriptor(proto, name)!.value;
  // Presigning is local CPU work on S3, not a storage round trip.
  if (typeof method !== "function" || name === "constructor" || name === "getPresignedUrl") continue;
  proto[name] = function (...args: unknown[]) {
    // copyObject is get + put on local disk but one request on S3: count the outer call only.
    if (insideCall.getStore()) return method.apply(this, args);
    calls[name] = (calls[name] ?? 0) + 1;
    return insideCall.run(true, async () => {
      if (latencyMs > 0) await Bun.sleep(latencyMs);
      const result = await method.apply(this, args);
      if (name === "listObjects" && !(args[1] as { maxKeys?: number } | undefined)?.maxKeys) {
        // S3 answers 1,000 entries at a time, one request after the other.
        const morePages = Math.max(0, Math.ceil((result.objects.length + result.prefixes.length) / 1_000) - 1);
        calls[name] += morePages;
        if (latencyMs > 0 && morePages > 0) await Bun.sleep(latencyMs * morePages);
      }
      return result;
    });
  };
}

// Embeddings without a network or a model: hash each word into 768 dimensions,
// so texts that share words are close and every run gets the same vectors.
function embed(text: string): string {
  const vector = new Float32Array(768);
  for (const word of text.toLowerCase().split(/\W+/)) {
    const hash = Bun.hash.wyhash(word);
    vector[Number(hash % 768n)] += hash & 1024n ? 1 : -1;
  }
  const norm = Math.hypot(...vector) || 1;
  return Buffer.from(vector.map((v) => v / norm).buffer).toString("base64");
}

globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  if (!String(url).endsWith("/embeddings")) throw new Error(`the bench daemon has no network: ${url}`);
  const { input } = JSON.parse(String(init?.body));
  const data = [input].flat().map((text, index) => ({ index, embedding: embed(text) }));
  return Response.json({ data });
}) as unknown as typeof fetch;

/** How long this thread has waited for a free CPU so far. Linux only: elsewhere the wait stays in the times. */
function queuedMs(): number {
  try {
    return Number(readFileSync("/proc/self/schedstat", "utf-8").split(" ")[1]) / 1e6;
  } catch {
    return 0;
  }
}

// Time each request here as well: a client on a busy machine mostly measures the queue for a CPU.
let serverMs: number[] = [];
const serve = Bun.serve;
Bun.serve = ((options: { fetch: (...args: unknown[]) => Promise<Response> }) => {
  const { fetch } = options;
  return serve({
    ...options,
    async fetch(this: unknown, ...args: unknown[]) {
      const queued = queuedMs();
      const start = performance.now();
      try {
        return await fetch.apply(this, args);
      } finally {
        const ms = performance.now() - start;
        serverMs.push(Math.max(0.001, ms - (queuedMs() - queued)));
      }
    },
  } as unknown as Parameters<typeof serve>[0]);
}) as unknown as typeof serve;

const globCache = await import(join(process.env.BENCH_TREE!, "packages/core/src/ops/glob-cache.ts")).catch(() => null);

process.on("message", (message: { forgetDrive?: [orgId: string, driveId: string] }) => {
  if (message.forgetDrive) globCache?.invalidateDriveGlobListings?.(...message.forgetDrive);
  const { user, system } = process.cpuUsage();
  process.send!({ calls, cpuMs: (user + system) / 1_000, serverMs });
  if (!message.forgetDrive) serverMs = [];
});
