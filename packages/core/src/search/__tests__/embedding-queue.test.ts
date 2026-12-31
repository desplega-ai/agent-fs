import { describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import type { DB } from "../../db/index.js";
import { createTestContext, rawDb } from "../../test-utils.js";
import { write } from "../../ops/write.js";
import { indexTextForSearch } from "../../ops/search-index.js";
import { createDrive } from "../../identity/drives.js";
import { runPendingEmbeddings } from "../embedding-migration.js";
import { EmbeddingGemmaProvider } from "../embeddings/embeddinggemma.js";
import type { EmbeddingGemmaWorker } from "../embeddings/embeddinggemma-worker.js";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { MAX_QUEUED_EMBED_CHARS, withEmbeddingSlot } from "../pipeline.js";

const pendingCount = async (db: DB) =>
  (await rawDb(db).prepare("SELECT COUNT(*) AS n FROM files WHERE embedding_status = 'pending'").get() as { n: number }).n;

/** JS heap after a full collection: strings count toward it, SQLite pages do not. */
function heapBytes(): number {
  Bun.gc(true);
  return heapStats().heapSize;
}

const TEXT_CHARS = 1_000_000;
const FILES = 24;
const QUEUE_BUDGET_CHARS = MAX_QUEUED_EMBED_CHARS;

describe("on-write embedding queue", () => {
  test("waiting jobs hold a bounded amount of text, and every file is embedded", async () => {
    const { ctx, db } = await createTestContext();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let calls = 0;
    const provider: EmbeddingProvider = {
      name: "fake",
      dimensions: 768,
      async embedQuery() { return [1, ...new Array(767).fill(0)]; },
      async embedDocuments(texts) {
        calls++;
        await gate;
        return texts.map(() => [1, ...new Array(767).fill(0)]);
      },
    };
    ctx.embeddingProvider = provider;

    try {
      // Two jobs take both embedding slots and wait on the gate.
      await write(ctx, { path: "/busy-0.txt", content: "busy zero" });
      await write(ctx, { path: "/busy-1.txt", content: "busy one" });
      for (let i = 0; i < 200 && calls < 2; i++) await Bun.sleep(5);
      expect(calls).toBe(2);
      for (let i = 0; i < FILES; i++) await write(ctx, { path: `/big-${i}.txt`, content: `small ${i}` });

      // Control: the heap measure sees text the test itself keeps.
      const controlBase = heapBytes();
      let kept: string[] = [];
      for (let i = 0; i < FILES; i++) kept.push(Buffer.alloc(TEXT_CHARS, `k${i} `).toString());
      // Clear of the bound below by 4 MB, not near the full 24 MB: GC can free unrelated garbage between the two reads.
      expect(heapBytes() - controlBase).toBeGreaterThan(QUEUE_BUDGET_CHARS + 4_000_000 + 4_000_000);
      kept = [];

      const base = heapBytes();
      for (let i = 0; i < FILES; i++) {
        await indexTextForSearch(ctx, `/big-${i}.txt`, Buffer.alloc(TEXT_CHARS, `w${i} `).toString());
      }
      const retained = heapBytes() - base;
      expect(retained).toBeLessThan(QUEUE_BUDGET_CHARS + 4_000_000);
    } finally {
      open();
    }

    for (let i = 0; i < 3000 && await pendingCount(db) > 0; i++) await Bun.sleep(10);
    expect(await pendingCount(db)).toBe(0);
    const statuses = await rawDb(db).prepare("SELECT embedding_status AS s FROM files WHERE path LIKE '/big-%'").all() as { s: string }[];
    expect(statuses.map((row) => row.s)).toEqual(new Array(FILES).fill("indexed"));
  }, 60_000);

  test("files past the budget are embedded from storage", async () => {
    const { ctx, db } = await createTestContext();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const embedded: string[] = [];
    ctx.embeddingProvider = {
      name: "fake",
      dimensions: 768,
      async embedQuery() { return [1, ...new Array(767).fill(0)]; },
      async embedDocuments(texts) {
        await gate;
        embedded.push(texts.join(""));
        return texts.map(() => [1, ...new Array(767).fill(0)]);
      },
    };
    const files = Math.ceil(QUEUE_BUDGET_CHARS / TEXT_CHARS) + 2;
    const savedShare = process.env.AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE;
    process.env.AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE = "1";
    try {
      for (let i = 0; i < files; i++) {
        await write(ctx, { path: `/big-${i}.txt`, content: Buffer.alloc(TEXT_CHARS, `w${i} `).toString() });
      }
    } finally {
      open();
    }

    try {
      for (let i = 0; i < 3000 && await pendingCount(db) > 0; i++) await Bun.sleep(10);
    } finally {
      if (savedShare === undefined) delete process.env.AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE;
      else process.env.AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE = savedShare;
    }
    expect(await pendingCount(db)).toBe(0);
    for (let i = 0; i < files; i++) {
      const chunk = await rawDb(db).prepare("SELECT content FROM content_chunks WHERE file_path = ? ORDER BY chunk_index LIMIT 1").get(`/big-${i}.txt`) as
        | { content: string }
        | null;
      expect(chunk?.content.startsWith(`w${i} `)).toBe(true);
    }
    expect(embedded.length).toBeGreaterThanOrEqual(files);
  }, 60_000);
});

describe("embedding slot order", () => {
  const VECTOR = [1, ...new Array(767).fill(0)];
  /** Paragraphs of 1,500 characters: the chunker makes one chunk of each. */
  const paragraphs = (n: number) => Array.from({ length: n }, (_, i) => `${i} `.padEnd(1498, "word ") + "\n\n").join("");

  /** Records the file name of every `embedDocuments` call. The first two calls wait for `open()`. */
  function gatedProvider(batchSize?: number) {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const calls: { title: string; texts: number }[] = [];
    const provider: EmbeddingProvider = {
      name: "fake",
      dimensions: 768,
      batchSize,
      async embedQuery() { return VECTOR; },
      async embedDocuments(texts, { title }) {
        calls.push({ title, texts: texts.length });
        await gate;
        await Bun.sleep(0);
        return texts.map(() => VECTOR);
      },
    };
    return { provider, calls, open };
  }

  /** Takes one of the two slots until the returned function is called. */
  const holdSlot = () => new Promise<() => void>((held) => {
    void withEmbeddingSlot({ driveId: "held", chars: 0 }, () => new Promise<void>((free) => held(free)));
  });

  async function settle(db: DB) {
    for (let i = 0; i < 3000 && await pendingCount(db) > 0; i++) await Bun.sleep(5);
    expect(await pendingCount(db)).toBe(0);
  }

  test("short files and another drive go ahead of long files", async () => {
    const { ctx, db, orgId, userId } = await createTestContext();
    const other = { ...ctx, driveId: (await createDrive(db, { orgId, name: "other", creatorUserId: userId })).id };
    const { provider, calls, open } = gatedProvider(1);
    ctx.embeddingProvider = other.embeddingProvider = provider;
    // A job reads the database between its slot and its provider call, so with two slots at work
    // the calls can come in another order than the slots were given.
    const freeSlot = await holdSlot();
    try {
      for (let i = 0; i < 3; i++) await write(ctx, { path: `/big-${i}.md`, content: paragraphs(40) });
      for (let i = 0; i < 4; i++) await write(ctx, { path: `/small-${i}.md`, content: "short note" });
      await write(other, { path: "/other.md", content: "short note" });
      open();
      await settle(db);
    } finally {
      freeSlot();
    }

    const order = calls.map((call) => call.title);
    // A long file holds the slot, and can get it once more: every 8th slot goes to the oldest file.
    // The other drive is served next, then the short files.
    expect(order.indexOf("other.md")).toBeLessThanOrEqual(2);
    for (let i = 0; i < 4; i++) expect(order.indexOf(`small-${i}.md`)).toBeLessThan(12);
    // The long files finish one after the other instead of all at the end.
    expect(order.lastIndexOf("big-0.md")).toBeLessThan(order.lastIndexOf("big-2.md") - 30);
    const chunks = await rawDb(db).prepare("SELECT chunk_index AS i FROM content_chunks WHERE file_path = '/big-1.md' ORDER BY id").all() as { i: number }[];
    expect(chunks.map((row) => row.i)).toEqual(Array.from({ length: 40 }, (_, i) => i));
  }, 60_000);

  test("a long file finishes while short files of its drive keep arriving", async () => {
    const { ctx, db } = await createTestContext();
    const { provider, calls, open } = gatedProvider(1);
    ctx.embeddingProvider = provider;
    open();
    await write(ctx, { path: "/big.md", content: paragraphs(10) });
    const bigStatus = async () => (await rawDb(db).prepare("SELECT embedding_status AS s FROM files WHERE path = '/big.md'").get() as { s: string }).s;
    let next = 0;
    for (; next < 1000 && await bigStatus() === "pending"; ) {
      // Keep at least five short files waiting.
      if (await pendingCount(db) < 6) {
        await Promise.all(Array.from({ length: 6 }, () => write(ctx, { path: `/small-${next++}.md`, content: "short note" })));
      }
      await Bun.sleep(0);
    }
    expect(await bigStatus()).toBe("indexed");
    expect(calls.filter((call) => call.title === "big.md")).toHaveLength(10);
    await settle(db);
  }, 60_000);

  test("a newer write stops the embedding of the old text", async () => {
    const { ctx, db } = await createTestContext();
    const { provider, calls, open } = gatedProvider(1);
    ctx.embeddingProvider = provider;
    await write(ctx, { path: "/note.md", content: paragraphs(40) });
    await write(ctx, { path: "/note.md", content: "new text" });
    open();
    await settle(db);
    expect(calls.length).toBeLessThan(5);
    expect(await rawDb(db).prepare("SELECT content FROM content_chunks WHERE file_path = '/note.md'").all()).toEqual([{ content: "new text" }]);
  }, 60_000);

  test("a failed batch keeps the old chunks, and the slot is free again", async () => {
    const { ctx, db } = await createTestContext();
    const { provider, open } = gatedProvider(1);
    open();
    ctx.embeddingProvider = provider;
    await write(ctx, { path: "/note.md", content: "old text" });
    await settle(db);
    let calls = 0;
    ctx.embeddingProvider = { ...provider, async embedDocuments() { return ++calls % 2 ? [VECTOR] : []; } };
    for (let i = 0; i < 3; i++) {
      await write(ctx, { path: "/note.md", content: paragraphs(3 + i) });
      await settle(db);
      expect(await rawDb(db).prepare("SELECT embedding_status AS s FROM files").get()).toEqual({ s: "failed" });
    }
    expect(await rawDb(db).prepare("SELECT content FROM content_chunks").all()).toEqual([{ content: "old text" }]);
    ctx.embeddingProvider = provider;
    await write(ctx, { path: "/after.md", content: "short note" });
    await settle(db);
  }, 60_000);

  test("a provider without a batch size gets a file in one call", async () => {
    const { ctx, db } = await createTestContext();
    const { provider, calls, open } = gatedProvider();
    open();
    ctx.embeddingProvider = provider;
    await write(ctx, { path: "/big.md", content: paragraphs(40) });
    await settle(db);
    expect(calls).toEqual([{ title: "big.md", texts: 40 }]);
  }, 60_000);

  test("a long file in the migration gives its slot to short files between two EmbeddingGemma calls", async () => {
    const { ctx, db } = await createTestContext();
    await write(ctx, { path: "/big.md", content: paragraphs(40) });
    await rawDb(db).exec("UPDATE files SET embedding_status = 'pending'");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const titles: string[] = [];
    const call = async (_type: string, { title }: { title: string }) => {
      titles.push(title);
      await gate;
      await Bun.sleep(0);
      return VECTOR;
    };
    ctx.embeddingProvider = new EmbeddingGemmaProvider({ call } as unknown as EmbeddingGemmaWorker);
    const run = runPendingEmbeddings(db, ctx.s3, ctx.embeddingProvider);
    while (titles.length === 0) await Bun.sleep(1);
    for (let i = 0; i < 40; i++) await write(ctx, { path: `/small-${i}.md`, content: "short note" });
    open();
    expect(await run).toMatchObject({ indexed: 1 });
    await settle(db);
    expect(titles.filter((title) => title === "big.md")).toHaveLength(40);
    // With a slot of its own, the long file would be finished by then.
    const lastShort = titles.lastIndexOf("small-39.md");
    expect(titles.slice(0, lastShort).filter((title) => title === "big.md").length).toBeLessThan(20);
  }, 60_000);
});
