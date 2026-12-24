import { openSqliteDatabase, type SqliteDatabase } from "@/storage-sqlite";
import type { DB } from "@/storage";
import { getDbPath } from "../config.js";

export { creationOrder, schema } from "@/storage";
export type { DB } from "@/storage";

/** Opens a SQLite file, `~/.agent-fs/agent-fs.db` by default. */
export function createDatabase(dbPath?: string): SqliteDatabase {
  return openSqliteDatabase(dbPath ?? getDbPath());
}

/** The deployment's database. */
export async function openDatabase(): Promise<DB> {
  return createDatabase();
}
