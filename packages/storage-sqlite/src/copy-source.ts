import "./setup-sqlite.js";

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import * as sqliteVec from "sqlite-vec";
import type { CopySource } from "@/storage";
import { hasLegacyFts, isLegacyFtsTable } from "./fts-migration.js";

/** `rowid` stands for the hidden one: other engines need the column to keep the insertion order. */
const WITH_ROWID = ["org_members", "drives", "comments", "events", "webhook_subscriptions"];

/** Opens a database file for reading only. A running daemon does not disturb it: all reads see one moment. */
export function openCopySource(path: string): CopySource {
  if (!existsSync(path)) throw new Error(`No database at ${path}`);
  const sqlite = new Database(path, { readonly: true });
  sqliteVec.load(sqlite);
  sqlite.exec("PRAGMA busy_timeout = 5000");
  sqlite.exec("BEGIN");
  if (isLegacyFtsTable(sqlite) || hasLegacyFts(sqlite)) {
    sqlite.close();
    throw new Error("This database still has the search index of an older release. Start the daemon on it once with this release, wait for the index migration, then stop the daemon and copy again");
  }

  const tables = copyTables(sqlite);
  return {
    tables,
    *rows(table, columns) {
      if (table === "chunk_vectors") {
        const select = columns.map((column) => (column === "drive_id" ? "coalesce(c.drive_id, '')" : `v.${column}`));
        const rows = sqlite
          .prepare(`SELECT ${select} FROM chunk_vectors v LEFT JOIN content_chunks c ON c.id = v.chunk_id`)
          .iterate() as Iterable<Record<string, unknown>>;
        for (const row of rows) {
          yield Object.values(row).map((value) =>
            value instanceof Uint8Array ? new Float32Array(value.slice().buffer) : value
          );
        }
        return;
      }
      const rows = sqlite.prepare(`SELECT ${columns.map((column) => `"${column}"`)} FROM ${table} ORDER BY rowid`).iterate();
      for (const row of rows as Iterable<Record<string, unknown>>) yield Object.values(row);
    },
    lastId(table) {
      const row = sqlite.query<{ seq: number }, [string]>("SELECT seq FROM sqlite_sequence WHERE name = ?").get(table);
      return row?.seq ?? 0;
    },
    close: () => sqlite.close(),
  };
}

/** Every table that holds data, with its columns. */
export function copyTables(sqlite: Database): Map<string, readonly string[]> {
  const names = sqlite
    .query<{ name: string }, []>(
      `SELECT name FROM pragma_table_list WHERE schema = 'main' AND name <> 'files_fts'
       AND type IN ('table', 'virtual') AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'chunk_vectors_*'`
    )
    .all();
  const tables = new Map<string, readonly string[]>();
  for (const { name } of names) {
    const columns = sqlite.query<{ name: string }, []>(`PRAGMA table_info(${name})`).all().map((column) => column.name);
    if (name === "chunk_vectors") columns.push("drive_id");
    if (WITH_ROWID.includes(name)) columns.push("rowid");
    tables.set(name, columns);
  }
  return tables;
}
