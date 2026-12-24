import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { write } from "../../ops/write.js";
import { createTestContext } from "../../test-utils.js";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { embedChunks } from "../vector-cache.js";

/** The vector depends on the title and the text, and `calls` holds the texts of every request. */
function fakeProvider() {
  const calls: string[][] = [];
  const vector = (title: string, text: string) => {
    const hash = Number(Bun.hash.crc32(`${title}\n${text}`));
    return Array.from({ length: 768 }, (_, i) => Math.sin(hash + i));
  };
  const provider: EmbeddingProvider = {
    name: "fake",
    dimensions: 768,
    async embedQuery(text) { return vector("", text); },
    async embedDocuments(texts, { title }) {
      calls.push(texts);
      return texts.map((text) => vector(title, text));
    },
  };
  return { provider, calls };
}

const file = { path: "/docs/a.md", driveId: "d1" };

describe("embedChunks", () => {
  test("a rewrite embeds only the changed chunk and stores the vectors of a fresh index", async () => {
    // Each paragraph becomes one chunk.
    const paragraphs = Array.from({ length: 6 }, (_, i) => `${i} `.padEnd(1498, "word "));
    const changed = [...paragraphs];
    changed[3] = "new ".padEnd(1498, "text ");
    const index = async (versions: string[][]) => {
      const { ctx, db } = createTestContext();
      const { provider, calls } = fakeProvider();
      ctx.embeddingProvider = provider;
      const raw = (db as any).$client as Database;
      for (const version of versions) {
        await write(ctx, { path: "/a.md", content: version.join("\n\n") });
        while (raw.prepare("SELECT 1 FROM files WHERE embedding_status = 'pending'").get()) await Bun.sleep(1);
      }
      const rows = raw.prepare(
        "SELECT c.chunk_index, c.content, v.embedding FROM content_chunks c JOIN chunk_vectors v ON v.chunk_id = c.id ORDER BY c.chunk_index"
      ).all();
      return { calls, rows };
    };

    const rewritten = await index([paragraphs, changed]);
    const fresh = await index([changed]);
    expect(rewritten.calls.map((texts) => texts.length)).toEqual([6, 1]);
    expect(rewritten.rows).toHaveLength(6);
    expect(rewritten.rows).toEqual(fresh.rows);
  });

  test("another title, drive or provider gets its own vectors", async () => {
    const { provider, calls } = fakeProvider();
    const [first] = (await embedChunks(provider, file, ["text"]))!;
    expect((await embedChunks(provider, file, ["text"]))![0]).toEqual(first);
    expect(calls).toHaveLength(1);

    // The title is part of the model input, so the same text in another file has another vector.
    const [otherFile] = (await embedChunks(provider, { ...file, path: "/docs/b.md" }, ["text"]))!;
    expect(otherFile).not.toEqual(first);
    await embedChunks(provider, { ...file, driveId: "d2" }, ["text"]);
    expect(calls).toHaveLength(3);

    const other = fakeProvider();
    await embedChunks(other.provider, file, ["text"]);
    expect(other.calls).toHaveLength(1);
  });

  test("repeated chunks keep their order", async () => {
    const { provider, calls } = fakeProvider();
    const [b] = (await embedChunks(provider, file, ["b"]))!;
    const vectors = (await embedChunks(provider, file, ["a", "b", "a", "c"]))!;
    expect(calls).toEqual([["b"], ["a", "c"]]);
    expect(vectors[1]).toEqual(b);
    expect(vectors[0]).toEqual(vectors[2]);
    expect(vectors[3]).not.toEqual(vectors[0]);
  });

  test("with a batch size, only missing chunks make batches, and a stopped run keeps them", async () => {
    const { provider, calls } = fakeProvider();
    const batched: EmbeddingProvider = { ...provider, batchSize: 1 };
    await embedChunks(batched, file, ["b"]);
    const before: number[] = [];
    const stopAtSecond = async (index: number) => (before.push(index), false);
    expect(await embedChunks(batched, file, ["a", "b", "c"], stopAtSecond)).toBeNull();
    // "b" is cached, so the second batch starts at chunk 2.
    expect(before).toEqual([2]);
    expect(await embedChunks(batched, file, ["a", "b", "c"])).toHaveLength(3);
    expect(calls).toEqual([["b"], ["a"], ["c"]]);
  });

  test("a wrong vector count or a bad vector fails and is not cached", async () => {
    const { provider } = fakeProvider();
    const broken: EmbeddingProvider = { ...provider, embedDocuments: async () => [] };
    await expect(embedChunks(broken, file, ["text"])).rejects.toThrow("returned 0 vectors for 1 chunks");
    broken.embedDocuments = async () => [new Array(768).fill(0)];
    await expect(embedChunks(broken, file, ["text"])).rejects.toThrow("zero or non-finite length");
    broken.embedDocuments = provider.embedDocuments;
    expect(await embedChunks(broken, file, ["text"])).toEqual(await embedChunks(provider, file, ["text"]));
  });

  test("the cache drops the vectors used longest ago", async () => {
    const { provider, calls } = fakeProvider();
    await embedChunks(provider, file, ["kept", "dropped"]);
    const fill = Array.from({ length: 4095 }, (_, i) => `fill ${i}`);
    await embedChunks(provider, file, [...fill, "kept"]);
    await embedChunks(provider, file, ["kept"]);
    expect(calls).toHaveLength(2);
    await embedChunks(provider, file, ["dropped"]);
    expect(calls.at(-1)).toEqual(["dropped"]);
  });
});
