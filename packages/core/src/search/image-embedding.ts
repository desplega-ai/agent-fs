import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { getEmbeddingExcludeDrives } from "../config.js";
import { runDetached } from "../otel.js";
import type { OpContext } from "../ops/types.js";
import { FILE_QUEUES } from "@/storage";
import { schema, type DB } from "../db/index.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { getS3Key } from "../ops/versioning.js";
import { EmbeddingInitializationError, type EmbeddingProvider } from "./embeddings/provider.js";
import {
  DEFAULT_CPU_SHARE,
  clearMeta,
  embeddingFormat,
  migrationCpuShare,
  parseMarker,
  pauseForCpuShare,
  processCpuMs,
  readMeta,
  storedFormat,
  writeMeta,
} from "./embedding-migration.js";
import { deleteChunks, fileAtVersion, readCurrentVersion, withEmbeddingMigrationSlot, withEmbeddingSlot } from "./pipeline.js";
import { PDF_PAGE_IMAGES, canRenderPdfPages, renderPdfPages } from "./pdf.js";
import { toUnitVector } from "./vectors.js";

const CURRENT_KEY = "image_job_current";

export function imageEligible(provider: EmbeddingProvider | null | undefined, mime: string, pdfPageImages: boolean, driveId: string): boolean {
  if (getEmbeddingExcludeDrives().includes(driveId)) return false;
  return mime === "application/pdf" ? pdfPageImages : !!provider?.supportsMime?.(mime);
}

export function queueImageEmbeddings(ctx: OpContext): void {
  if (!ctx.embeddingProvider) return;
  const provider = ctx.embeddingProvider;
  void runDetached(() => scheduleImageEmbeddings(ctx.db, ctx.s3, provider, {
    cpuShare: migrationCpuShare(process.env.AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE),
    log: (msg) => console.log(msg),
  }));
}

export interface ImageEmbeddingOptions {
  cpuShare?: number;
  log?: (msg: string) => void;
  batchSize?: number;
  cpuMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PendingImageEmbeddingsResult {
  indexed: number;
  failed: number;
  superseded: number;
}

/** Recover an interrupted file and queue supported files that have no image status. */
export async function prepareImageEmbeddings(
  db: DB,
  provider: EmbeddingProvider
): Promise<boolean> {
  const pdfPageImages = await canRenderPdfPages(provider);
  if ((await storedFormat(db)) !== embeddingFormat(provider)) return false;
  const { files } = schema;
  const excludedDrives = getEmbeddingExcludeDrives();
  const current = await readMeta(db, CURRENT_KEY);
  await db.transaction(async (tx) => {
    if (current !== undefined) {
      const file = parseMarker(current);
      if (file) {
        await tx.update(files).set({ imageEmbeddingStatus: excludedDrives.includes(file.driveId) ? null : "failed" })
          .where(fileAtVersion(file)).run();
      }
      await clearMeta(tx, CURRENT_KEY);
    }
    const unqueued = sql.raw(FILE_QUEUES.imageUnqueued);
    const mimes = (await tx.selectDistinct({ mime: files.contentType }).from(files).where(unqueued).all())
      .map((row) => row.mime!)
      .filter((mime) => mime === "application/pdf" ? pdfPageImages : !!provider.supportsMime?.(mime));
    if (mimes.length > 0) {
      await tx.update(files).set({ imageEmbeddingStatus: "pending" })
        .where(and(unqueued, inArray(files.contentType, mimes), notInArray(files.driveId, excludedDrives))).run();
    }
  });
  return (await db.select({ path: files.path }).from(files)
    .where(and(sql.raw(FILE_QUEUES.imagePending), notInArray(files.driveId, excludedDrives)))
    .limit(1).get()) !== undefined;
}

export function runPendingImageEmbeddings(
  db: DB,
  s3: StorageAdapter,
  provider: EmbeddingProvider,
  opts: ImageEmbeddingOptions = {}
): Promise<PendingImageEmbeddingsResult> {
  return withEmbeddingMigrationSlot(db, async () => {
    const result: PendingImageEmbeddingsResult = { indexed: 0, failed: 0, superseded: 0 };
    if (!provider.supportsMime?.("image/png") || !provider.embedParts) return result;
    const pdfPageImages = await canRenderPdfPages(provider);
    const { files, drives, contentChunks } = schema;
    const log = opts.log ?? (() => {});
    if ((await storedFormat(db)) !== embeddingFormat(provider)) {
      log("Image embedding deferred because the provider format migration did not complete.");
      return result;
    }
    const cpuMs = opts.cpuMs ?? processCpuMs;
    const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
    let cursor = ["", ""];
    for (;;) {
      const rows = await db
        .select({
          orgId: drives.orgId,
          driveId: files.driveId,
          path: files.path,
          version: files.currentVersionId,
          mime: files.contentType,
        })
        .from(files)
        .innerJoin(drives, eq(drives.id, files.driveId))
        .where(and(
          sql.raw(FILE_QUEUES.imagePending),
          sql`(${files.driveId}, ${files.path}) > (${cursor[0]}, ${cursor[1]})`,
          notInArray(files.driveId, getEmbeddingExcludeDrives())
        ))
        .orderBy(files.driveId, files.path)
        .limit(opts.batchSize ?? 50)
        .all();
      if (rows.length === 0) break;
      for (const row of rows) {
        cursor = [row.driveId, row.path];
        if ((await readCurrentVersion(db, row)) !== row.version) {
          result.superseded++;
          continue;
        }
        const setStatus = (status: "indexed" | "failed" | null) =>
          db.update(files).set({ imageEmbeddingStatus: status }).where(fileAtVersion(row)).run();
        if (!imageEligible(provider, row.mime ?? "", pdfPageImages, row.driveId)) {
          await setStatus(null);
          continue;
        }
        await writeMeta(db, CURRENT_KEY, JSON.stringify({ driveId: row.driveId, path: row.path, version: row.version }));
        try {
          const { parts, vectors } = await embedImageFile(s3, provider, row, { ...opts, cpuMs, sleep });
          const replaced = await db.transaction(async (tx) => {
            if ((await readCurrentVersion(tx, row)) !== row.version) return false;
            await deleteChunks(tx, row, "image");
            if (parts.length > 0) {
              const chunks = await tx.insert(contentChunks)
                .values(parts.map((part, i) => ({
                  filePath: row.path,
                  driveId: row.driveId,
                  chunkIndex: i,
                  content: "",
                  charOffset: 0,
                  tokenCount: 0,
                  page: part.page,
                  kind: "image" as const,
                })))
                .returning({ id: contentChunks.id, index: contentChunks.chunkIndex });
              await tx.search.insertVectors(
                chunks.map(({ id, index }) => ({ chunkId: id, driveId: row.driveId, vector: vectors[index] }))
              );
            }
            await setStatus("indexed");
            return true;
          }, { snapshot: true });
          if (replaced) result.indexed++;
          else result.superseded++;
        } catch (err) {
          if (err instanceof EmbeddingInitializationError) throw err;
          if ((await setStatus("failed")).changes > 0) result.failed++;
          else result.superseded++;
          log(`image embedding failed for ${row.path}: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          await clearMeta(db, CURRENT_KEY);
        }
      }
      log(`image embedding: ${result.indexed} embedded, ${result.failed} failed, ${result.superseded} superseded`);
    }
    return result;
  });
}

type ImageRow = { orgId: string; driveId: string; path: string; version: string | null; mime: string | null };

async function embedImageFile(
  s3: StorageAdapter,
  provider: EmbeddingProvider,
  row: ImageRow,
  opts: ImageEmbeddingOptions & { cpuMs: () => number; sleep: (ms: number) => Promise<void> }
): Promise<{ parts: { page: number | null; data: Uint8Array }[]; vectors: Float32Array[] }> {
  const mime = row.mime ?? "";
  const object = await s3.getObject(getS3Key(row.orgId, row.driveId, row.path));
  const parts = mime === "application/pdf"
    ? await renderPdfPages(object.body, PDF_PAGE_IMAGES)
    : [{ page: null, data: object.body }];
  const vectors: Float32Array[] = [];
  for (const part of parts) {
    const cpuStart = opts.cpuMs();
    try {
      // An image takes its turn like a file of one chunk.
      const embedded = await withEmbeddingSlot({ driveId: row.driveId, chars: 2000 }, () => provider.embedParts!([
        { mime: mime === "application/pdf" ? "image/png" : mime, data: part.data },
      ]));
      if (embedded.length !== 1) throw new Error(`Embedding provider returned ${embedded.length} vectors for one image`);
      vectors.push(toUnitVector(embedded[0], provider.dimensions));
    } finally {
      const pauseMs = pauseForCpuShare(opts.cpuMs() - cpuStart, opts.cpuShare ?? DEFAULT_CPU_SHARE);
      if (pauseMs >= 1) await opts.sleep(pauseMs);
    }
  }
  return { parts, vectors };
}

const scheduledRuns = new WeakMap<DB, { running: Promise<void>; rerun: boolean }>();

/** Start one image job. A concurrent request causes another scan after the current scan. */
export function scheduleImageEmbeddings(
  db: DB,
  s3: StorageAdapter,
  provider: EmbeddingProvider,
  opts: ImageEmbeddingOptions = {}
): Promise<void> {
  if (!provider.supportsMime?.("image/png") || !provider.embedParts) return Promise.resolve();
  const active = scheduledRuns.get(db);
  if (active) {
    active.rerun = true;
    return active.running;
  }
  const state = { running: Promise.resolve(), rerun: false };
  state.running = (async () => {
    try {
      do {
        state.rerun = false;
        await runPendingImageEmbeddings(db, s3, provider, opts);
      } while (state.rerun);
    } catch (err) {
      (opts.log ?? console.error)(`image embedding job stopped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // Delete before this async function settles. A later request must start a new run.
      scheduledRuns.delete(db);
    }
  })();
  scheduledRuns.set(db, state);
  return state.running;
}
