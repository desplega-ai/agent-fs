import { bootStep } from "../boot-log.js";
import { getEmbeddingExcludeDrives, getEmbeddingMaxBytes, getMaxUploadBytes } from "../config.js";
import type { Database } from "bun:sqlite";
import type { DB } from "../db/index.js";
import type { StorageAdapter } from "../storage/adapter.js";
import type { EmbeddingProvider } from "./embeddings/provider.js";
import { getS3Key } from "../ops/versioning.js";
import { extractIndexableText, detectMimeType, isHtmlMimeType } from "../ops/mime.js";
import { withPathLock } from "../ops/path-lock.js";
import { readForSearch } from "../ops/read-for-search.js";
import { removeFromIndex } from "./fts.js";
import {
  clearEmbeddings,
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

export function storedFormat(sqlite: Database): string | undefined {
  const row = sqlite.prepare("SELECT value FROM meta WHERE key = ?").get(FORMAT_KEY) as { value: string } | null;
  return row?.value;
}

export function hasChunks(sqlite: Database): boolean {
  return !!sqlite.prepare("SELECT 1 FROM content_chunks LIMIT 1").get();
}

/** Warm the provider before a format change. A failed warmup leaves the index unchanged. */
export async function prepareEmbeddingMigrationWithWarmup(sqlite: Database, provider: EmbeddingProvider): Promise<boolean> {
  if (storedFormat(sqlite) !== embeddingFormat(provider)) {
    try {
      await provider.embedQuery("warmup");
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err).replace(/[\r\n]+/g, " ");
      console.error(`[agent-fs] Embedding warmup failed. Migration skipped: ${message}`);
      return false;
    }
  }
  return bootStep("embedding queue check", () => prepareEmbeddingMigration(sqlite, provider));
}

/** Returns `true` when `runPendingEmbeddings()` has files to embed. */
export function prepareEmbeddingMigration(sqlite: Database, provider: EmbeddingProvider): boolean {
  const format = embeddingFormat(provider);
  const setMeta = sqlite.prepare(
    "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );

  if (storedFormat(sqlite) !== format) {
    sqlite.transaction(() => {
      sqlite
        .prepare("UPDATE files SET embedding_status = 'pending' WHERE embedding_status IN ('indexed', 'skipped') AND is_deleted = 0")
        .run();
      sqlite.prepare("DELETE FROM chunk_vectors WHERE chunk_id IN (SELECT id FROM content_chunks WHERE kind = 'image')").run();
      sqlite.prepare("DELETE FROM content_chunks WHERE kind = 'image'").run();
      sqlite.prepare("UPDATE files SET image_embedding_status = NULL").run();
      setMeta.run(FORMAT_KEY, format);
    })();
  }

  const maxBytes = getEmbeddingMaxBytes();
  const excludedDrives = getEmbeddingExcludeDrives();
  const settings = [
    { key: MAX_BYTES_KEY, value: maxBytes === undefined ? "" : String(maxBytes), fallback: "" },
    { key: EXCLUDE_DRIVES_KEY, value: JSON.stringify(excludedDrives), fallback: "[]" },
  ].map((setting) => {
    const stored = sqlite.prepare("SELECT value FROM meta WHERE key = ?").get(setting.key) as { value: string } | null;
    const previous = stored?.value ?? setting.fallback;
    return { ...setting, previous, changed: previous !== setting.value };
  });
  let previousDrives: string[] = [];
  try {
    const parsed = JSON.parse(settings[1].previous);
    if (Array.isArray(parsed)) previousDrives = parsed.filter((id): id is string => typeof id === "string");
  } catch {
    // A malformed list must not prevent startup.
  }
  const addedDrives = JSON.stringify(excludedDrives.filter((id) => !previousDrives.includes(id)));
  const removedDrives = JSON.stringify(previousDrives.filter((id) => !excludedDrives.includes(id)));
  sqlite.transaction(() => {
    if (settings[0].changed) {
      sqlite.prepare(
        `UPDATE files SET embedding_status = 'pending'
         WHERE is_deleted = 0 AND drive_id NOT IN (SELECT value FROM json_each(?)) AND (
           embedding_status = 'skipped' OR (
             embedding_status = 'indexed' AND COALESCE((
               SELECT octet_length(d.content) FROM files_fts_docs d
               WHERE d.drive_id = files.drive_id AND d.path = files.path
             ), CASE WHEN content_type = 'application/pdf' THEN 0 ELSE size END) > ?
           ) OR (
             embedding_status IS NULL AND ? IS NOT NULL AND EXISTS (
               SELECT 1 FROM files_fts_docs d
               WHERE d.drive_id = files.drive_id AND d.path = files.path
                 AND octet_length(d.content) > ?
             )
           )
         )`
      ).run(JSON.stringify(excludedDrives), maxBytes ?? Number.MAX_SAFE_INTEGER, maxBytes ?? null, maxBytes ?? null);
    }
    if (settings[1].changed) {
      sqlite.prepare(
        `UPDATE files SET embedding_status = 'pending'
         WHERE is_deleted = 0 AND drive_id IN (SELECT value FROM json_each(?))
           AND embedding_status IN ('indexed', 'pending', 'failed')`
      ).run(addedDrives);
      sqlite.prepare(
        `UPDATE files SET embedding_status = 'pending'
         WHERE is_deleted = 0 AND drive_id IN (SELECT value FROM json_each(?)) AND embedding_status = 'skipped'`
      ).run(removedDrives);
      sqlite.prepare(
        `DELETE FROM chunk_vectors WHERE chunk_id IN (
           SELECT id FROM content_chunks WHERE kind = 'image' AND drive_id IN (SELECT value FROM json_each(?))
         )`
      ).run(addedDrives);
      sqlite.prepare("DELETE FROM content_chunks WHERE kind = 'image' AND drive_id IN (SELECT value FROM json_each(?))").run(addedDrives);
      sqlite.prepare("UPDATE files SET image_embedding_status = NULL WHERE drive_id IN (SELECT value FROM json_each(?))").run(addedDrives);
    }
    for (const setting of settings) setMeta.run(setting.key, setting.value);
  })();

  // Keyed by format too: a new provider gets its own try at old failures.
  const retry = `${format}#${FAILED_RETRY}`;
  const retried = sqlite.prepare("SELECT value FROM meta WHERE key = ?").get(FAILED_RETRY_KEY) as
    | { value: string }
    | null;
  if (retried?.value !== retry) {
    sqlite.transaction(() => {
      sqlite
        .prepare("UPDATE files SET embedding_status = 'pending' WHERE embedding_status = 'failed' AND is_deleted = 0")
        .run();
      setMeta.run(FAILED_RETRY_KEY, retry);
    })();
  }

  // A processed PDF always ends indexed, skipped or failed, so IS NULL selects only PDFs that still need the backfill.
  // See indexFileEmbeddings.pageStarts for the terminal PDF status rule.
  sqlite
    .prepare(
      "UPDATE files SET embedding_status = 'pending' " +
        "WHERE embedding_status IS NULL AND is_deleted = 0 AND content_type = 'application/pdf'"
    )
    .run();

  prepareHtmlTextRefresh(sqlite);

  // Last, so this boot's failed-file retry cannot queue the interrupted file again.
  const current = sqlite.prepare("SELECT value FROM meta WHERE key = ?").get(CURRENT_KEY) as { value: string } | null;
  if (current) {
    sqlite.transaction(() => {
      try {
        const file = JSON.parse(current.value) as { driveId: string; path: string; version: string | null };
        // In an excluded drive the pass reads HTML only, so only an HTML file can have stopped it there.
        const stored = sqlite.prepare("SELECT content_type AS contentType FROM files WHERE drive_id = ? AND path = ?")
          .get(file.driveId, file.path) as { contentType: string | null } | null;
        if (!excludedDrives.includes(file.driveId) || isHtmlMimeType(stored?.contentType ?? detectMimeType(file.path))) {
          sqlite.prepare(
            `UPDATE files SET embedding_status = 'failed'
             WHERE drive_id = ? AND path = ? AND embedding_status = 'pending' AND current_version_id IS ? AND is_deleted = 0`
          ).run(file.driveId, file.path, file.version);
        }
      } catch {
        // A malformed marker must not prevent startup.
      }
      sqlite.prepare("DELETE FROM meta WHERE key = ?").run(CURRENT_KEY);
    })();
  }

  return !!sqlite
    .prepare("SELECT 1 FROM files WHERE embedding_status = 'pending' AND is_deleted = 0 LIMIT 1")
    .get();
}

/**
 * Once: HTML indexed before its text was extracted still holds raw markup in
 * FTS and in its chunks, so every HTML file is marked `pending`, whatever its
 * status. `runPendingEmbeddings()` reads them again, in excluded drives too.
 * Without an embedding provider that pass never runs: the server calls this at
 * boot and the `reindex` op, which takes `pending` files, refreshes FTS.
 */
export function prepareHtmlTextRefresh(sqlite: Database): void {
  const done = sqlite.prepare("SELECT value FROM meta WHERE key = ?").get(HTML_TEXT_KEY) as { value: string } | null;
  if (done?.value === String(HTML_TEXT)) return;
  sqlite.transaction(() => {
    // A row with no stored type is HTML by its extension, as `detectMimeType()` has it.
    sqlite
      .prepare(
        "UPDATE files SET embedding_status = 'pending' WHERE is_deleted = 0 AND " +
          "(lower(ltrim(content_type)) LIKE 'text/html%' OR (content_type IS NULL AND lower(path) LIKE '%.html'))"
      )
      .run();
    sqlite
      .prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(HTML_TEXT_KEY, String(HTML_TEXT));
  })();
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
  const sqlite = (db as any).$client as Database;
  return withPathLock(file.driveId, [file.path], async () => {
    const current = sqlite
      .query("SELECT size FROM files WHERE drive_id = ? AND path = ? AND current_version_id IS ? AND is_deleted = 0")
      .get(file.driveId, file.path, file.version) as { size: number } | null;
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

type PendingRow = {
  orgId: string;
  driveId: string;
  path: string;
  version: string | null;
  contentType: string | null;
};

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
    const sqlite = (db as any).$client as Database;
    try {
      if (!await prepareEmbeddingMigrationWithWarmup(sqlite, provider)) return null;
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
  const sqlite = (db as any).$client as Database;
  const batchSize = opts.batchSize ?? 50;
  const log = opts.log ?? (() => {});
  const cpuShare = opts.cpuShare ?? DEFAULT_CPU_SHARE;
  const cpuMs = opts.cpuMs ?? processCpuMs;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const result: PendingEmbeddingsResult = { indexed: 0, failed: 0, skipped: 0, superseded: 0 };

  // One pass in key order. A row that a write queues again behind the cursor
  // is left to that write's own job, so the loop always ends.
  const selectBatch = sqlite.prepare(
    `SELECT drives.org_id AS orgId, files.drive_id AS driveId, files.path AS path,
            files.current_version_id AS version, files.content_type AS contentType
     FROM files INNER JOIN drives ON drives.id = files.drive_id
     WHERE files.embedding_status = 'pending' AND files.is_deleted = 0
       AND (files.drive_id, files.path) > (?, ?)
     ORDER BY files.drive_id, files.path
     LIMIT ?`
  );
  // Only while the row still holds the version that was read.
  const setStatus = sqlite.prepare(
    `UPDATE files SET embedding_status = ?
     WHERE drive_id = ? AND path = ? AND embedding_status = 'pending' AND current_version_id IS ?`
  );
  const setCurrent = sqlite.prepare(
    "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );
  const clearCurrent = sqlite.prepare("DELETE FROM meta WHERE key = ?");

  let cursor: [string, string] = ["", ""];

  for (;;) {
    const rows = selectBatch.all(cursor[0], cursor[1], batchSize) as PendingRow[];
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
        setCurrent.run(CURRENT_KEY, JSON.stringify({ driveId: row.driveId, path: row.path, version: row.version }));
        const read = () => readForSearch(s3, getS3Key(row.orgId, row.driveId, row.path));
        // A page over the raw cap is not read and leaves both indexes below. PDFs keep their backfill.
        const object = html ? await readHtmlUnderUploadCap(db, row, read) : await read();
        let contentType = row.contentType ?? detectMimeType(row.path);
        let extracted: Awaited<ReturnType<typeof extractIndexableText>> = null;
        if (object) {
          contentType = object.contentType;
          extracted = object.body && await extractIndexableText(object.body, contentType);
        }
        clearCurrent.run(CURRENT_KEY);
        // Nothing to embed: drop chunks of an older, text version too.
        if (extracted === null) {
          // A page that opts out with `noindex` leaves full-text search too, in the
          // same transaction as the version check so a newer write keeps its entry.
          const cleared = sqlite.transaction(() => {
            if (!clearEmbeddings(db, row, "text")) return false;
            if (isHtmlMimeType(contentType)) removeFromIndex(db, row);
            return true;
          })();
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
        clearCurrent.run(CURRENT_KEY);
        // indexFileEmbeddings marks its own failures; this covers the read.
        setStatus.run("failed", row.driveId, row.path, row.version);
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
