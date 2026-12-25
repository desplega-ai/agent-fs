import { bootStep } from "../boot-log.js";
import { getEmbeddingExcludeDrives, getEmbeddingMaxBytes, getMaxUploadBytes } from "../config.js";
import { and, eq, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { FILE_QUEUES } from "@/storage";
import { schema, type DB } from "../db/index.js";
import type { StorageAdapter } from "../storage/adapter.js";
import type { EmbeddingProvider } from "./embeddings/provider.js";
import { getS3Key } from "../ops/versioning.js";
import { extractIndexableText, detectMimeType, isHtmlMimeType } from "../ops/mime.js";
import { withPathLock } from "../ops/path-lock.js";
import { readForSearch } from "../ops/read-for-search.js";
import {
  clearEmbeddings,
  fileAtVersion,
  indexFileEmbeddings,
  withEmbeddingSlot,
  withEmbeddingMigrationSlot,
} from "./pipeline.js";

/**
 * Re-embeds stored files when their vectors stop matching what the running
 * server writes:
 *
 *   1. `prepareEmbeddingMigrationWithWarmup()` (at boot): when the provider or
 *      the vector format differs from the one recorded in `meta`, it first
 *      embeds one query, so a provider that cannot load changes nothing. Then
 *      `prepareEmbeddingMigration()` deletes image chunks and their vectors
 *      when the format changes. It also resets image statuses and marks every
 *      indexed file `pending`. The `reindex` op skips indexed files, so only
 *      this path refreshes them. Once per `FAILED_RETRY` and format, it also
 *      marks `failed` files `pending`: nothing else retries them.
 *      It also marks NULL-status PDFs pending for a one-time text backfill.
 *      Once, it marks every HTML file pending (`prepareHtmlTextRefresh()`).
 *   2. `runPendingEmbeddings()` (async, in the background): embeds every
 *      `pending` file again. A crash leaves the rest `pending`, so the next
 *      boot resumes. The file being read at the crash is marked `failed`
 *      instead, so one file cannot stop every boot. It also picks up files
 *      whose on-write job never ran.
 *
 * Search keeps working meanwhile. Old and new vectors rank together until the
 * run ends.
 */

export const FORMAT_KEY = "embedding_format";
export const MAX_BYTES_KEY = "embedding_max_bytes";
export const EXCLUDE_DRIVES_KEY = "embedding_exclude_drives";

/**
 * Bump a provider's revision whenever its stored vectors must be rebuilt.
 * v2: unit length. local v3: chunks over 512 tokens embedded in one batch.
 */
const REVISIONS: Record<string, number> = { local: 3 };

const FAILED_RETRY_KEY = "embedding_failed_retry";
const CURRENT_KEY = "embedding_job_current";

/**
 * Bump to retry every `failed` file once more on the next boot, after a fix
 * to the embedding path. 1: empty text, and OpenAI requests over its limits.
 */
const FAILED_RETRY = 1;

const HTML_TEXT_KEY = "html_text_extraction";

/**
 * Bump to index every HTML file again on the next boot, after a change to the
 * text extracted from HTML. 1: text without markup, and `noindex`.
 */
const HTML_TEXT = 1;

export function embeddingFormat(provider: EmbeddingProvider): string {
  return `${provider.name}:v${REVISIONS[provider.name] ?? 2}`;
}

/** Reads one value of the `meta` table. */
export async function readMeta(db: DB, key: string): Promise<string | undefined> {
  const row = await db.get<{ value: string } | undefined>(sql`SELECT value FROM meta WHERE key = ${key}`);
  return row?.value;
}

export async function writeMeta(db: DB, key: string, value: string): Promise<void> {
  await db.run(sql`INSERT INTO meta(key, value) VALUES (${key}, ${value}) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
}

export async function clearMeta(db: DB, key: string): Promise<void> {
  await db.run(sql`DELETE FROM meta WHERE key = ${key}`);
}

/** Deletes the image chunks that match `where`, with their vectors. */
async function deleteImageChunks(db: DB, where?: SQL): Promise<void> {
  const images = and(eq(schema.contentChunks.kind, "image"), where);
  await db.run(sql`DELETE FROM chunk_vectors WHERE chunk_id IN (SELECT ${schema.contentChunks.id} FROM ${schema.contentChunks} WHERE ${images})`);
  await db.delete(schema.contentChunks).where(images).run();
}

export function storedFormat(db: DB): Promise<string | undefined> {
  return readMeta(db, FORMAT_KEY);
}

export async function hasChunks(db: DB): Promise<boolean> {
  return (await db.select({ id: schema.contentChunks.id }).from(schema.contentChunks).limit(1).get()) !== undefined;
}

/** Warm the provider before a format change. A failed warmup leaves the index unchanged. */
export async function prepareEmbeddingMigrationWithWarmup(db: DB, provider: EmbeddingProvider): Promise<boolean> {
  if ((await storedFormat(db)) !== embeddingFormat(provider)) {
    try {
      await provider.embedQuery("warmup");
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err).replace(/[\r\n]+/g, " ");
      console.error(`[agent-fs] Embedding warmup failed. Migration skipped: ${message}`);
      return false;
    }
  }
  return bootStep("embedding queue check", () => prepareEmbeddingMigration(db, provider));
}

/** Returns `true` when `runPendingEmbeddings()` has files to embed. */
export async function prepareEmbeddingMigration(db: DB, provider: EmbeddingProvider): Promise<boolean> {
  const format = embeddingFormat(provider);
  const { files } = schema;
  const live = eq(files.isDeleted, false);

  if ((await storedFormat(db)) !== format) {
    await db.transaction(async (tx) => {
      await tx.update(files).set({ embeddingStatus: "pending" })
        .where(and(inArray(files.embeddingStatus, ["indexed", "skipped"]), live)).run();
      await deleteImageChunks(tx);
      await tx.update(files).set({ imageEmbeddingStatus: null }).run();
      await writeMeta(tx, FORMAT_KEY, format);
    });
  }

  const maxBytes = getEmbeddingMaxBytes();
  const excludedDrives = getEmbeddingExcludeDrives();
  const maxBytesSetting = maxBytes === undefined ? "" : String(maxBytes);
  const maxBytesChanged = ((await readMeta(db, MAX_BYTES_KEY)) ?? "") !== maxBytesSetting;
  const drivesSetting = JSON.stringify(excludedDrives);
  const previousDrivesSetting = (await readMeta(db, EXCLUDE_DRIVES_KEY)) ?? "[]";
  let previousDrives: string[] = [];
  try {
    const parsed = JSON.parse(previousDrivesSetting);
    if (Array.isArray(parsed)) previousDrives = parsed.filter((id): id is string => typeof id === "string");
  } catch {
    // A malformed list must not prevent startup.
  }
  const addedDrives = excludedDrives.filter((id) => !previousDrives.includes(id));
  const removedDrives = previousDrives.filter((id) => !excludedDrives.includes(id));
  await db.transaction(async (tx) => {
    if (maxBytesChanged) {
      // Bytes of the text in the full-text index; NULL when the file has none.
      const textBytes = sql`(
        SELECT octet_length(d.content) FROM files_fts_docs d
        WHERE d.drive_id = ${files.driveId} AND d.path = ${files.path}
      )`;
      await tx.update(files).set({ embeddingStatus: "pending" })
        .where(and(live, notInArray(files.driveId, excludedDrives), or(
          eq(files.embeddingStatus, "skipped"),
          maxBytes === undefined ? undefined : and(
            eq(files.embeddingStatus, "indexed"),
            sql`COALESCE(${textBytes}, CASE WHEN ${files.contentType} = 'application/pdf' THEN 0 ELSE ${files.size} END) > ${maxBytes}`
          ),
          maxBytes === undefined ? undefined : and(isNull(files.embeddingStatus), sql`${textBytes} > ${maxBytes}`),
        ))).run();
    }
    if (previousDrivesSetting !== drivesSetting) {
      await tx.update(files).set({ embeddingStatus: "pending" })
        .where(and(live, inArray(files.driveId, addedDrives), inArray(files.embeddingStatus, ["indexed", "pending", "failed"]))).run();
      await tx.update(files).set({ embeddingStatus: "pending" })
        .where(and(live, inArray(files.driveId, removedDrives), eq(files.embeddingStatus, "skipped"))).run();
      await deleteImageChunks(tx, inArray(schema.contentChunks.driveId, addedDrives));
      await tx.update(files).set({ imageEmbeddingStatus: null }).where(inArray(files.driveId, addedDrives)).run();
    }
    await writeMeta(tx, MAX_BYTES_KEY, maxBytesSetting);
    await writeMeta(tx, EXCLUDE_DRIVES_KEY, drivesSetting);
  });

  // Keyed by format too: a new provider gets its own try at old failures.
  const retry = `${format}#${FAILED_RETRY}`;
  if ((await readMeta(db, FAILED_RETRY_KEY)) !== retry) {
    await db.transaction(async (tx) => {
      await tx.update(files).set({ embeddingStatus: "pending" }).where(and(eq(files.embeddingStatus, "failed"), live)).run();
      await writeMeta(tx, FAILED_RETRY_KEY, retry);
    });
  }

  // A processed PDF always ends indexed, skipped or failed, so IS NULL selects only PDFs that still need the backfill.
  // See indexFileEmbeddings.pageStarts for the terminal PDF status rule.
  await db.update(files).set({ embeddingStatus: "pending" })
    .where(sql.raw(FILE_QUEUES.pdfUnqueued)).run();

  await prepareHtmlTextRefresh(db);

  // Last, so this boot's failed-file retry cannot queue the interrupted file again.
  const current = await readMeta(db, CURRENT_KEY);
  if (current !== undefined) {
    const file = parseMarker(current);
    await db.transaction(async (tx) => {
      if (file) {
        // In an excluded drive the pass reads HTML only, so only an HTML file can have stopped it there.
        const stored = await tx.select({ contentType: files.contentType }).from(files)
          .where(and(eq(files.driveId, file.driveId), eq(files.path, file.path))).get();
        if (!excludedDrives.includes(file.driveId) || isHtmlMimeType(stored?.contentType ?? detectMimeType(file.path))) {
          await tx.update(files).set({ embeddingStatus: "failed" })
            .where(and(fileAtVersion(file), eq(files.embeddingStatus, "pending"))).run();
        }
      }
      await clearMeta(tx, CURRENT_KEY);
    });
  }

  return (await db.select({ path: files.path }).from(files)
    .where(sql.raw(FILE_QUEUES.textPending)).limit(1).get()) !== undefined;
}

/** The file a job was reading when the process stopped, or `null` for a malformed marker, which must not prevent startup. */
export function parseMarker(value: string): { driveId: string; path: string; version: string | null } | null {
  try {
    const { driveId, path, version } = JSON.parse(value);
    if (typeof driveId !== "string" || typeof path !== "string") return null;
    return { driveId, path, version: version ?? null };
  } catch {
    return null;
  }
}

/**
 * Once: HTML indexed before its text was extracted still holds raw markup in
 * FTS and in its chunks, so every HTML file is marked `pending`, whatever its
 * status. `runPendingEmbeddings()` reads them again, in excluded drives too.
 * Without an embedding provider that pass never runs: the server calls this at
 * boot and the `reindex` op, which takes `pending` files, refreshes FTS.
 */
export async function prepareHtmlTextRefresh(db: DB): Promise<void> {
  if ((await readMeta(db, HTML_TEXT_KEY)) === String(HTML_TEXT)) return;
  const { files } = schema;
  await db.transaction(async (tx) => {
    // A row with no stored type is HTML by its extension, as `detectMimeType()` has it.
    await tx.update(files).set({ embeddingStatus: "pending" })
      .where(and(eq(files.isDeleted, false), or(
        sql`lower(ltrim(${files.contentType})) LIKE 'text/html%'`,
        and(isNull(files.contentType), sql`lower(${files.path}) LIKE '%.html'`)
      ))).run();
    await writeMeta(tx, HTML_TEXT_KEY, String(HTML_TEXT));
  });
}

/**
 * Reads an HTML file for search unless it is over the raw upload cap. upload-finish does not read
 * such an upload back (ops/upload.ts), so neither the boot pass nor `reindex` does. Returns `null`,
 * without a read, when the file is over the cap or no longer at `version`. The path lock keeps a
 * larger upload from landing between the size check and the read.
 */
export function readHtmlUnderUploadCap<T>(
  db: DB,
  file: { driveId: string; path: string; version: string | null },
  read: () => Promise<T>
): Promise<T | null> {
  return withPathLock(file.driveId, [file.path], async () => {
    const current = await db.select({ size: schema.files.size }).from(schema.files)
      .where(fileAtVersion(file)).get();
    return current && current.size <= getMaxUploadBytes() ? read() : null;
  });
}

export interface PendingEmbeddingsResult {
  indexed: number;
  failed: number;
  /** Files in excluded drives, over either size limit, or with no text eligible for embedding. */
  skipped: number;
  /** Files written again during the run; the write's own job embeds them. */
  superseded: number;
}

export const DEFAULT_CPU_SHARE = 0.25;
const MAX_PAUSE_MS = 30_000;

/**
 * Share of CPU time the migration may use, from
 * `AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE`. A number above 0 and at most 1;
 * anything else gives the default. 1 runs without pauses.
 */
export function migrationCpuShare(raw: string | undefined): number {
  const value = Number(raw?.trim());
  return raw?.trim() && value > 0 && value <= 1 ? value : DEFAULT_CPU_SHARE;
}

/** Process CPU time (user + system) in milliseconds. */
export function processCpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

/** Pause after `cpuUsedMs` of work so the work uses at most `cpuShare` of CPU time. */
export function pauseForCpuShare(cpuUsedMs: number, cpuShare: number): number {
  return Math.min(MAX_PAUSE_MS, (cpuUsedMs * (1 - cpuShare)) / cpuShare);
}

export interface PendingEmbeddingsOptions {
  batchSize?: number;
  log?: (msg: string) => void;
  /**
   * After each file, pause so the migration uses at most this share of CPU time.
   * Full speed can exhaust the CPU quota on a small shared host and slow requests.
   * Defaults to 0.25. 1 runs without pauses.
   */
  cpuShare?: number;
  cpuMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Reserve the migration slot before warmup, so writes cannot start image work during startup. */
export function runEmbeddingMigration(
  db: DB,
  s3: StorageAdapter,
  provider: EmbeddingProvider,
  opts: PendingEmbeddingsOptions & { afterMigration?: () => void | Promise<void> } = {}
): Promise<PendingEmbeddingsResult | null> {
  return withEmbeddingMigrationSlot(db, async () => {
    try {
      if (!await prepareEmbeddingMigrationWithWarmup(db, provider)) return null;
      return await runPendingEmbeddingsUnlocked(db, s3, provider, opts);
    } finally {
      await opts.afterMigration?.();
    }
  });
}

export function runPendingEmbeddings(
  db: DB,
  s3: StorageAdapter,
  provider: EmbeddingProvider,
  opts: PendingEmbeddingsOptions = {}
): Promise<PendingEmbeddingsResult> {
  return withEmbeddingMigrationSlot(db, () => runPendingEmbeddingsUnlocked(db, s3, provider, opts));
}

async function runPendingEmbeddingsUnlocked(
  db: DB,
  s3: StorageAdapter,
  provider: EmbeddingProvider,
  opts: PendingEmbeddingsOptions = {}
): Promise<PendingEmbeddingsResult> {
  const { files, drives } = schema;
  const batchSize = opts.batchSize ?? 50;
  const log = opts.log ?? (() => {});
  const cpuShare = opts.cpuShare ?? DEFAULT_CPU_SHARE;
  const cpuMs = opts.cpuMs ?? processCpuMs;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const result: PendingEmbeddingsResult = { indexed: 0, failed: 0, skipped: 0, superseded: 0 };

  let cursor: [string, string] = ["", ""];

  for (;;) {
    // One pass in key order. A row that a write queues again behind the cursor
    // is left to that write's own job, so the loop always ends.
    const rows = await db
      .select({
        orgId: drives.orgId,
        driveId: files.driveId,
        path: files.path,
        version: files.currentVersionId,
        contentType: files.contentType,
      })
      .from(files)
      .innerJoin(drives, eq(drives.id, files.driveId))
      .where(and(
        sql.raw(FILE_QUEUES.textPending),
        sql`(${files.driveId}, ${files.path}) > (${cursor[0]}, ${cursor[1]})`
      ))
      .orderBy(files.driveId, files.path)
      .limit(batchSize)
      .all();
    if (rows.length === 0) break;

    for (const row of rows) {
      cursor = [row.driveId, row.path];
      const cpuStart = cpuMs();
      try {
        // FTS holds the extracted text of an HTML page, so an excluded drive's pages are read too:
        // indexFileEmbeddings refreshes FTS and sends nothing to the provider.
        const html = isHtmlMimeType(row.contentType ?? detectMimeType(row.path));
        if (!html && getEmbeddingExcludeDrives().includes(row.driveId)) {
          result[await indexFileEmbeddings(db, provider, { ...row, content: "" })]++;
          continue;
        }
        // Spans the read and extraction only; a marker left at boot names the file that stopped the process.
        await writeMeta(db, CURRENT_KEY, JSON.stringify({ driveId: row.driveId, path: row.path, version: row.version }));
        const read = () => readForSearch(s3, getS3Key(row.orgId, row.driveId, row.path));
        // A page over the raw cap is not read and leaves both indexes below. PDFs keep their backfill.
        const object = html ? await readHtmlUnderUploadCap(db, row, read) : await read();
        let contentType = row.contentType ?? detectMimeType(row.path);
        let extracted: Awaited<ReturnType<typeof extractIndexableText>> = null;
        if (object) {
          contentType = object.contentType;
          extracted = object.body && await extractIndexableText(object.body, contentType);
        }
        await clearMeta(db, CURRENT_KEY);
        // Nothing to embed: drop chunks of an older, text version too.
        if (extracted === null) {
          // A page that opts out with `noindex` leaves full-text search too, in the
          // same transaction as the version check so a newer write keeps its entry.
          const cleared = await db.transaction(async (tx) => {
            if (!(await clearEmbeddings(tx, row, "text"))) return false;
            if (isHtmlMimeType(contentType)) await tx.search.deleteDocument(row);
            return true;
          }, { snapshot: true });
          if (cleared) result.skipped++;
          else result.superseded++;
          continue;
        }
        const outcome = await withEmbeddingSlot({ driveId: row.driveId, chars: extracted.text.length }, (yieldSlot) =>
          indexFileEmbeddings(db, provider, {
            path: row.path,
            driveId: row.driveId,
            content: extracted.text,
            pageStarts: extracted.pageStarts,
            // FTS holds extracted text for these two, so a backfill refreshes it with the vectors.
            refreshFts: extracted.pageStarts !== undefined || isHtmlMimeType(contentType),
            version: row.version,
            yieldSlot,
          })
        );
        result[outcome]++;
      } catch (err) {
        await clearMeta(db, CURRENT_KEY);
        // indexFileEmbeddings marks its own failures; this covers the read.
        // Only while the row still holds the version that was read.
        await db.update(files).set({ embeddingStatus: "failed" })
          .where(and(fileAtVersion(row), eq(files.embeddingStatus, "pending"))).run();
        result.failed++;
        log(`embedding failed for ${row.path}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        // CPU used / pause = share / (1 - share). Requests run during the pause.
        const pauseMs = pauseForCpuShare(cpuMs() - cpuStart, cpuShare);
        if (pauseMs >= 1) await sleep(pauseMs);
      }
    }

    log(
      `embedding migration: ${result.indexed} embedded, ${result.failed} failed, ${result.skipped} skipped, ${result.superseded} superseded`
    );
  }

  return result;
}

const scheduledRuns = new WeakMap<DB, { running: Promise<void>; rerun: boolean }>();

/**
 * Embeds `pending` files in the background, reading each from storage. A request
 * during a run causes another pass after it, so a file queued behind the cursor is not missed.
 */
export function schedulePendingEmbeddings(db: DB, s3: StorageAdapter, provider: EmbeddingProvider): Promise<void> {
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
        await runPendingEmbeddings(db, s3, provider, {
          cpuShare: migrationCpuShare(process.env.AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE),
        });
      } while (state.rerun);
    } catch (err) {
      console.error(`[agent-fs] pending embedding run stopped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      scheduledRuns.delete(db);
    }
  })();
  scheduledRuns.set(db, state);
  return state.running;
}
