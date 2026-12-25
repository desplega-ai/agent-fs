import type { TransactionSQL } from "bun";
import { StorageClient, StorageDatabase } from "@/storage";
import { connect, PostgresDriver } from "./client.js";
import { PostgresDialect } from "./dialect.js";
import { MIGRATIONS } from "./schema.js";
import { PostgresSearch } from "./search.js";

/** Advisory lock numbers. Any fixed values do; other programs must not share them. */
const MIGRATION_LOCK = 4_172_301;
const SERVER_LOCK = 4_172_302;

export class PostgresDatabase extends StorageDatabase {
  constructor(driver: PostgresDriver) {
    super(new StorageClient(driver), new PostgresDialect(), (db) => new PostgresSearch(db));
  }
}

/** Connects, and creates or upgrades the schema. */
export async function openPostgresDatabase(url: string): Promise<PostgresDatabase> {
  await migrate(url);
  return new PostgresDatabase(new PostgresDriver(connect(url)));
}

/** Runs on its own connection: a migration may take longer than a request may. */
async function migrate(url: string): Promise<void> {
  const pool = connect(url, { max: 1, statementTimeoutMs: 0 });
  try {
    const [{ encoding }] = await pool`SELECT current_setting('server_encoding') AS encoding`;
    if (encoding !== "UTF8") throw new Error(`The Postgres database must use the UTF8 encoding, not ${encoding}`);

    await pool.begin(async (tx) => {
      // Two processes that start together must not both create the tables.
      await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`;
      await tx`CREATE TABLE IF NOT EXISTS agent_fs_schema (version INTEGER NOT NULL)`;
      const [{ version }] = await tx`SELECT coalesce(max(version), 0) AS version FROM agent_fs_schema`;
      if (version > MIGRATIONS.length) {
        throw new Error(`This database was created by a newer agent-fs (schema ${version}, this one knows ${MIGRATIONS.length})`);
      }
      if (version === MIGRATIONS.length) return;
      if (version === 0) await requireVectorExtension(tx);
      else console.log(`Upgrading the Postgres schema from version ${version} to ${MIGRATIONS.length}. This can take minutes.`);
      for (const migration of MIGRATIONS.slice(version)) await tx.unsafe(migration);
      await tx`DELETE FROM agent_fs_schema`;
      await tx`INSERT INTO agent_fs_schema (version) VALUES (${MIGRATIONS.length})`;
    });
  } finally {
    await pool.close();
  }
}

async function requireVectorExtension(tx: TransactionSQL): Promise<void> {
  try {
    await tx`CREATE EXTENSION IF NOT EXISTS vector`;
  } catch (cause) {
    throw new Error("agent-fs needs the pgvector extension. Install it, or ask an administrator to run CREATE EXTENSION vector in this database", { cause });
  }
  const [{ version }] = await tx`SELECT extversion AS version FROM pg_extension WHERE extname = 'vector'`;
  const [major, minor] = version.split(".").map(Number);
  // hnsw.iterative_scan is from 0.8. Without it a search in a small drive finds next to nothing.
  if (major === 0 && minor < 8) throw new Error(`agent-fs needs pgvector 0.8 or newer. This database has ${version}`);
}

/**
 * Lets one API process at a time use the database. File locks, writes in
 * flight and live events are in that process's memory, so a second one would
 * break them. A session holds the lock, so a crash releases it.
 *
 * Waits for `waitMs`, as an old process may still be shutting down in a
 * deploy. `onLost` runs when another process took over while the connection
 * was down.
 */
export async function holdServerLock(url: string, onLost: () => void, waitMs = 60_000): Promise<{ release(): Promise<void> }> {
  const session = connect(url, { max: 1, idleTimeout: 0 });
  // True as well when this session holds the lock already.
  const lock = async (): Promise<boolean> => (await session`SELECT pg_try_advisory_lock(${SERVER_LOCK}) AS locked`)[0].locked;

  const deadline = Date.now() + waitMs;
  while (!(await lock())) {
    if (Date.now() >= deadline) {
      await session.close();
      throw new Error("Another agent-fs server is using this Postgres database. Stop it first: only one can run per database");
    }
    await Bun.sleep(500);
  }

  const timer = setInterval(async () => {
    // An error means that Postgres is unreachable, for every other process too.
    if ((await lock().catch(() => true)) === false) {
      clearInterval(timer);
      onLost();
    }
  }, 5_000);
  timer.unref();
  return {
    async release() {
      clearInterval(timer);
      await session.close();
    },
  };
}

export { copyToPostgres } from "./copy.js";
export { connect, PostgresDriver } from "./client.js";
