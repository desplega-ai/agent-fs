import { openSqliteDatabase, type SqliteDatabase } from "@/storage-sqlite";
import type { DB } from "@/storage";
import { getDatabaseUrl, getDbPath } from "../config.js";

export { creationOrder, schema } from "@/storage";
export type { DB } from "@/storage";

/** Opens a SQLite file, `~/.agent-fs/agent-fs.db` by default. */
export function createDatabase(dbPath?: string): SqliteDatabase {
  return openSqliteDatabase(dbPath ?? getDbPath());
}

/** The deployment's database: Postgres when AGENT_FS_DATABASE_URL is set, else the SQLite file. */
export async function openDatabase(): Promise<DB> {
  const url = getDatabaseUrl();
  if (!url) return createDatabase();
  // On demand: a SQLite deployment never loads the Postgres code.
  const { openPostgresDatabase } = await import("@/storage-postgres");
  return openPostgresDatabase(url);
}
