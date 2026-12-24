// MUST be imported before any Database usage
import "./setup-sqlite.js";

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as sqliteVec from "sqlite-vec";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { getDbPath } from "../config.js";
import * as schema from "./schema.js";
import { CREATE_TABLES_SQL, VEC_TABLE_SQL, FTS_SCHEMA_SQL } from "./raw.js";
import { runMigrations } from "./migrate.js";
import { isLegacyFtsTable } from "./fts-migration.js";
import { traceSql } from "./trace-sql.js";
import { isOtelEnabled } from "../otel.js";

export type DB = ReturnType<typeof createDatabase>;

// Compiled statements kept per connection, least recently used out first. Bun's
// default of 20 is below the ~100 SQL texts the ops use.
Database.MAX_QUERY_CACHE_SIZE = 200;

function loadSqliteVec(sqlite: Database): void {
  sqliteVec.load(sqlite);
}

/**
 * drizzle compiles its SQL again on every call through `client.prepare()`.
 * `query()` returns the statement compiled the last time instead. Safe to
 * share: drizzle runs a statement to the end before it returns.
 */
export function openDrizzle(sqlite: Database): ReturnType<typeof drizzle> {
  const db = drizzle(
    {
      prepare: (sql: string) => sqlite.query(sql),
      transaction: sqlite.transaction.bind(sqlite),
      exec: sqlite.exec.bind(sqlite),
    } as unknown as Database,
    { schema }
  );
  db.$client = sqlite;
  return db;
}

export function createDatabase(dbPath?: string): ReturnType<typeof drizzle> {
  const resolvedPath = dbPath ?? getDbPath();

  // Ensure parent directory exists
  const dir = dirname(resolvedPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const sqlite = new Database(resolvedPath);
  // Wait for another connection's write lock, including during WAL setup.
  sqlite.exec("PRAGMA busy_timeout=5000;");

  // Load sqlite-vec extension
  loadSqliteVec(sqlite);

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

  if (isOtelEnabled()) traceSql(sqlite);
  return openDrizzle(sqlite);
}

export { schema };
