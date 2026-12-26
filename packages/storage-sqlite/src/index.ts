// MUST be imported before any Database usage
import "./setup-sqlite.js";

import { Database } from "bun:sqlite";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import * as sqliteVec from "sqlite-vec";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { StorageClient, StorageDatabase, type DB } from "@/storage";
import { SqliteDriver } from "./client.js";
import { CREATE_TABLES_SQL, FTS_SCHEMA_SQL, VEC_TABLE_SQL } from "./raw.js";
import { runMigrations } from "./migrate.js";
import { isLegacyFtsTable, runFtsMigration } from "./fts-migration.js";
import { SqliteSearch } from "./search.js";
import { startFtsSearchWorker } from "./fts-worker.js";
import { startVectorSearchWorker } from "./vector-worker.js";
import { copyTables } from "./copy-source.js";

// Compiled statements kept per connection, least recently used out first. Bun's
// default of 20 is below the ~100 SQL texts the ops use.
Database.MAX_QUERY_CACHE_SIZE = 200;

export class SqliteDatabase extends StorageDatabase {
  constructor(
    /** The shared connection. Only this package and tests may touch it: a direct call skips the transaction lock. */
    readonly $client: Database,
    readonly path: string
  ) {
    super(new StorageClient(new SqliteDriver($client)), new SQLiteAsyncDialect(), (db) => new SqliteSearch(db, $client));
  }
}

/** Narrows a handle in code that only SQLite needs. */
export function isSqlite(db: DB): db is SqliteDatabase {
  return db instanceof SqliteDatabase;
}

/** Opens the database file, creating it or adding what an older release left out. */
export function openSqliteDatabase(path: string): SqliteDatabase {
  // Ensure parent directory exists
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const sqlite = new Database(path);
  // Wait for another connection's write lock, including during WAL setup.
  sqlite.exec("PRAGMA busy_timeout=5000;");

  sqliteVec.load(sqlite);

  // Enable WAL mode for concurrent reads during async embedding writes
  sqlite.exec("PRAGMA journal_mode=WAL;");
  sqlite.exec("PRAGMA foreign_keys=ON;");
  // sqlite-vec keeps 1,024 vectors in one 3 MB value and SQLite reads it from
  // the start for each vector. The default 2 MB page cache cannot hold it, so
  // every chunk stored or deleted read it from the file again.
  sqlite.exec("PRAGMA cache_size=-8000;");

  // Create all tables (idempotent)
  sqlite.exec(CREATE_TABLES_SQL);
  sqlite.exec(VEC_TABLE_SQL);
  // 0.16.7 had an opt-in int8 copy of the vectors (AGENT_FS_VECTOR_INDEX=int8).
  // It was slower than the exact scan on real disks and is gone: drop what it
  // left behind, trigger first, since the trigger writes to the table.
  sqlite.exec(`
    DROP TRIGGER IF EXISTS content_chunks_int8_delete;
    DROP TABLE IF EXISTS chunk_vectors_int8;
    DELETE FROM meta WHERE key = 'vec_int8_index';
  `);

  // The full-text index is only installed when the name is free. A database
  // from before 0.13.1 still has the internal-content `files_fts`; the daemon
  // migrates it (fts-migration.ts) and nothing else may touch it, so a newer
  // CLI binary cannot rename it under an older daemon on the same file.
  if (!isLegacyFtsTable(sqlite)) {
    sqlite.exec(FTS_SCHEMA_SQL);
  }

  // Run additive migrations for older DBs (idempotent)
  runMigrations(sqlite);

  return new SqliteDatabase(sqlite, path);
}

/** What `openCopySource(file).tables` is for a file of this release. */
export function currentCopyTables(): ReadonlyMap<string, readonly string[]> {
  const { $client: sqlite } = openSqliteDatabase(":memory:");
  try {
    return copyTables(sqlite);
  } finally {
    sqlite.close();
  }
}

/**
 * Moves searches to worker threads, which would otherwise stall every request
 * while SQLite scans, and finishes the full-text index copy.
 */
export function startSqliteSearch(
  db: SqliteDatabase,
  opts: { vectors: boolean; log: (message: string) => void }
): void {
  const { $client: sqlite, path } = db;
  if (opts.vectors) startVectorSearchWorker(sqlite, path);
  // Declines to start while files_fts_legacy exists. Searches run inline until the copy is done.
  startFtsSearchWorker(sqlite, path, { log: opts.log });
  runFtsMigration(sqlite, {
    log: opts.log,
    exclusive: (step) => db.client.withConnection(async () => step()),
  })
    .catch((err) => {
      console.error("search index migration failed (will resume on next start):", err);
    })
    .finally(() => startFtsSearchWorker(sqlite, path, { log: opts.log }));
}

export { prepareFtsMigration, runFtsMigration, hasLegacyFts, type FtsMigrationResult } from "./fts-migration.js";
export { runEmbeddingStatusMigration } from "./embedding-status-migration.js";
export { runPathNormalizationMigration } from "./path-normalization-migration.js";
export { openCopySource } from "./copy-source.js";
