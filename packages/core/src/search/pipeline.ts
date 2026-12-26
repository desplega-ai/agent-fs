import { eq, and, isNull, type SQL } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DB } from "../db/index.js";
import type { EmbeddingProvider } from "./embeddings/provider.js";
import { chunkContent, type Chunk } from "./chunker.js";
import { stripBase64 } from "./strip-base64.js";
import { embedChunks } from "./vector-cache.js";
import { getEmbeddingExcludeDrives, getEmbeddingMaxBytes } from "../config.js";
import { withSpan } from "../otel.js";

// Simple concurrency semaphore
class Semaphore {
  private permits: number;
  private waiting: Array<() => void> = [];

  constructor(permits: number) {
    this.permits = permits;
  }

  async acquire(): Promise<() => void> {
    if (this.permits > 0) {
      this.permits--;
      return () => this.release();
    }

    return new Promise((resolve) => {
      this.waiting.push(() => {
        this.permits--;
        resolve(() => this.release());
      });
    });
  }

  private release(): void {
    this.permits++;
    const next = this.waiting.shift();
    if (next) next();
  }
}

type Waiting = { driveId: string; charsLeft: number; arrival: number; start: () => void };

/** Every Nth slot goes to the file that arrived first, so a long file always finishes. */
const OLDEST_FIRST_EVERY = 8;
let freeSlots = 2;
let grants = 0;
let arrivals = 0;
const waiting: Waiting[] = [];
const lastGrant = new Map<string, number>();

/**
 * Drives take turns, and within a drive the file with the least text left goes
 * first. So a bulk upload does not hold up another user's note, and neither does
 * a long file when the provider has a `batchSize`.
 */
function grantSlots(): void {
  while (freeSlots > 0 && waiting.length > 0) {
    const oldestFirst = ++grants % OLDEST_FIRST_EVERY === 0;
    const served = (job: Waiting) => lastGrant.get(job.driveId) ?? 0;
    const next = waiting.reduce((best, job) => {
      const order = oldestFirst
        ? job.arrival - best.arrival
        : served(job) - served(best) || job.charsLeft - best.charsLeft;
      return order < 0 ? job : best;
    });
    waiting.splice(waiting.indexOf(next), 1);
    lastGrant.set(next.driveId, grants);
    freeSlots--;
    next.start();
  }
}

const migrationSemaphores = new WeakMap<DB, Semaphore>();

/** Serialize text migrations and image jobs for this database. */
export async function withEmbeddingMigrationSlot<T>(db: DB, fn: () => Promise<T>): Promise<T> {
  let semaphore = migrationSemaphores.get(db);
  if (!semaphore) {
    semaphore = new Semaphore(1);
    migrationSemaphores.set(db, semaphore);
  }
  const release = await semaphore.acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Run `fn` in one of the embedding slots shared with on-write embedding.
 * A long `fn` calls `yieldSlot` with the text it has left between two batches,
 * and gets a slot back when its turn comes.
 */
export async function withEmbeddingSlot<T>(
  job: { driveId: string; chars: number },
  fn: (yieldSlot: (charsLeft: number) => Promise<void>) => Promise<T>
): Promise<T> {
  const arrival = ++arrivals;
  const wait = (charsLeft: number) =>
    new Promise<void>((start) => { waiting.push({ driveId: job.driveId, charsLeft, arrival, start }); });
  const release = () => {
    freeSlots++;
    grantSlots();
  };
  const first = wait(job.chars);
  grantSlots();
  await first;
  try {
    return await fn((charsLeft) => {
      // Wait before the release, so this job is compared with the others.
      const turn = wait(charsLeft);
      release();
      return turn;
    });
  } finally {
    release();
  }
}

/**
 * Text longer than this is not embedded. Chunking runs on the main thread, so
 * a 23 MB file blocked every request for many minutes on a small host. Its
 * batch would also exceed OpenAI's per-request limits.
 */
export const MAX_EMBED_CHARS = 2_000_000;

/** Chunk rows per INSERT. Bounds the statement's parameters. */
const CHUNK_INSERT_BATCH = 200;

/** Maps each chunk's first non-whitespace character to its PDF page. */
export function chunkPages(chunks: Chunk[], pageStarts: number[]): number[] {
  let pageIndex = 0;
  return chunks.map((chunk) => {
    const offset = chunk.charOffset + (chunk.content.length - chunk.content.trimStart().length);
    while (pageIndex + 1 < pageStarts.length && pageStarts[pageIndex + 1] <= offset) {
      pageIndex++;
    }
    return pageIndex + 1;
  });
}

export type ChunkKind = "text" | "image";
export type ChunkDeleteScope = ChunkKind | "all";

export async function deleteChunks(db: DB, params: { path: string; driveId: string }, kind: ChunkDeleteScope): Promise<void> {
  await db.transaction(async (tx) => {
    const removed = await tx
      .delete(schema.contentChunks)
      .where(
        and(
          eq(schema.contentChunks.filePath, params.path),
          eq(schema.contentChunks.driveId, params.driveId),
          kind === "all" ? undefined : eq(schema.contentChunks.kind, kind)
        )
      )
      .returning({ id: schema.contentChunks.id });
    await tx.search.deleteVectors(removed.map((chunk) => chunk.id));
  }, { join: true });
}

/**
 * Drops the file's chunks and clears its status, as for a file with no
 * indexable text. Does nothing and returns `false` when a newer write owns the
 * file (same `version` contract as `indexFileEmbeddings`).
 */
export async function clearEmbeddings(
  db: DB,
  params: { path: string; driveId: string; version: string | null },
  kind: ChunkDeleteScope
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if ((await readCurrentVersion(tx, params)) !== params.version) return false;
    await deleteChunks(tx, params, kind);
    await tx.update(schema.files)
      .set({
        ...(kind !== "image" ? { embeddingStatus: null } : {}),
        ...(kind !== "text" ? { imageEmbeddingStatus: null } : {}),
      })
      .where(
        and(
          eq(schema.files.path, params.path),
          eq(schema.files.driveId, params.driveId)
        )
      )
      .run();
    return true;
  }, { snapshot: true });
}

/** The file's `current_version_id`, or `undefined` when the file is gone or deleted. */
export async function readCurrentVersion(
  db: DB,
  params: { path: string; driveId: string }
): Promise<string | null | undefined> {
  const file = await db
    .select({
      currentVersionId: schema.files.currentVersionId,
      isDeleted: schema.files.isDeleted,
    })
    .from(schema.files)
    .where(
      and(
        eq(schema.files.path, params.path),
        eq(schema.files.driveId, params.driveId)
      )
    )
    .get();
  if (!file || file.isDeleted) return undefined;
  return file.currentVersionId ?? null;
}

/**
 * Embeds `content` and replaces the file's chunks.
 *
 * `version` is the `files.current_version_id` the caller read before it read
 * `content`. If a newer write has landed since, or the file was deleted, the
 * job changes nothing and returns `superseded`: the newer write owns the chunks and
 * the status. The check and the whole replacement run in one transaction, so
 * a failed insert rolls back to the previous index.
 *
 * Excluded drives and text over either size limit clear text chunks and end skipped.
 * Blank non-PDF text clears the chunks and status, and returns skipped.
 * Empty PDF text ends indexed with no chunks.
 */
export async function indexFileEmbeddings(
  db: DB,
  provider: EmbeddingProvider,
  params: {
    path: string;
    driveId: string;
    content: string;
    version: string | null;
    /**
     * Identifies PDF input. A PDF never ends with a NULL status, so the boot backfill runs once per PDF.
     */
    pageStarts?: number[];
    refreshFts?: boolean;
    /** From `withEmbeddingSlot`, when the caller holds a slot. */
    yieldSlot?: (charsLeft: number) => Promise<void>;
  }
): Promise<"indexed" | "skipped" | "superseded"> {
  const isCurrent = async () => (await readCurrentVersion(db, params)) === params.version;

  if (!(await isCurrent())) return "superseded";
  // Preserve PDF offsets for chunkPages. Other offsets refer to the stripped text.
  const content = params.pageStarts === undefined ? stripBase64(params.content) : params.content;
  const maxBytes = getEmbeddingMaxBytes();
  const skipped = getEmbeddingExcludeDrives().includes(params.driveId) || content.length > MAX_EMBED_CHARS ||
    (maxBytes !== undefined && Buffer.byteLength(content, "utf8") > maxBytes);

  try {
    // 1. Chunk content. Blank text has nothing to embed, and providers reject
    // an empty request.
    const chunks = skipped || content.trim() === ""
      ? []
      : await chunkContent(content);
    const status = skipped ? "skipped" : chunks.length === 0 && params.pageStarts === undefined ? null : "indexed";

    // 2. Generate and validate embeddings FIRST (before any DB writes)
    const vectors = await embedChunks(provider, params, chunks.map((c) => c.content), async (i) => {
      await params.yieldSlot?.(content.length - chunks[i].charOffset);
      // A newer write landed: do not embed the rest of the old text.
      return isCurrent();
    });
    if (vectors === null) return "superseded";
    const pages = params.pageStarts === undefined ? undefined : chunkPages(chunks, params.pageStarts);

    return await db.transaction(async (tx): Promise<"indexed" | "skipped" | "superseded"> => {
      if (!(await isCurrent())) return "superseded";

      // Refresh FTS inside this version-guarded transaction so an old version never overwrites a newer FTS row.
      if (params.refreshFts) {
        await tx.search.putDocument({ path: params.path, driveId: params.driveId, content: params.content });
      }

      // 3. Delete old chunks + vectors for this file
      await deleteChunks(tx, params, "text");

      // 4. Insert new chunks + vectors (paired)
      for (let start = 0; start < chunks.length; start += CHUNK_INSERT_BATCH) {
        const inserted = await tx
          .insert(schema.contentChunks)
          .values(chunks.slice(start, start + CHUNK_INSERT_BATCH).map((chunk, offset) => ({
            filePath: params.path,
            driveId: params.driveId,
            chunkIndex: start + offset,
            content: chunk.content,
            charOffset: chunk.charOffset,
            tokenCount: chunk.tokenCount,
            page: pages?.[start + offset] ?? null,
          })))
          .returning({ id: schema.contentChunks.id, chunkIndex: schema.contentChunks.chunkIndex });
        await tx.search.insertVectors(
          inserted.map(({ id, chunkIndex }) => ({ chunkId: id, driveId: params.driveId, vector: vectors[chunkIndex] }))
        );
      }

      // 5. Update embedding status
      await tx.update(schema.files)
        .set({ embeddingStatus: status })
        .where(
          and(
            eq(schema.files.path, params.path),
            eq(schema.files.driveId, params.driveId)
          )
        )
        .run();
      return status ?? "skipped";
    }, { snapshot: true });
  } catch (err) {
    // Mark as failed but don't block. When a newer write is pending, its own job sets the status.
    const { changes } = await db.update(schema.files)
      .set({ embeddingStatus: "failed" })
      .where(fileAtVersion(params))
      .run();
    if (changes === 0) return "superseded";
    throw err;
  }
}

/** Selects one file while it is live at `version`, so a version check and its write can be one statement. */
export function fileAtVersion(file: { path: string; driveId: string; version: string | null }): SQL {
  const { path, driveId, currentVersionId, isDeleted } = schema.files;
  return and(
    eq(path, file.path),
    eq(driveId, file.driveId),
    file.version === null ? isNull(currentVersionId) : eq(currentVersionId, file.version),
    eq(isDeleted, false)
  )!;
}

/** Text the on-write jobs may hold in memory while they wait for or use a slot. */
export const MAX_QUEUED_EMBED_CHARS = 8_000_000;
let queuedChars = 0;
let queuedJobs = 0;

/** On-write embedding jobs that wait for a slot or run now. */
export function embeddingQueueDepth(): number {
  return queuedJobs;
}

/**
 * Queues an embedding job that holds `content`, the text of `version`. The
 * caller has already committed the file's `pending` status with that version.
 * Returns `false` when the queue already holds `MAX_QUEUED_EMBED_CHARS` of text:
 * the file stays `pending` and the caller must start `schedulePendingEmbeddings`,
 * which reads it back from storage.
 */
export function scheduleEmbedding(
  db: DB,
  provider: EmbeddingProvider | null,
  params: { path: string; driveId: string; content: string; version: string | null; pageStarts?: number[] }
): boolean {
  if (!provider) return true;

  const chars = params.content.length;
  if (queuedChars + chars > MAX_QUEUED_EMBED_CHARS) return false;
  queuedChars += chars;
  queuedJobs++;

  void withEmbeddingSlot({ driveId: params.driveId, chars }, (yieldSlot) =>
    withSpan("embedding index", () => indexFileEmbeddings(db, provider, { ...params, yieldSlot }), {
      attributes: { "agentfs.embedding.chars": chars },
    })
  )
    .catch((e) => console.error("Embedding failed", { path: params.path, error: e }))
    .finally(() => {
      queuedChars -= chars;
      queuedJobs--;
    });
  return true;
}
