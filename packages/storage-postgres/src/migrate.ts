import type { SQL } from "bun";
import { connect } from "./client.js";
import { MIGRATION_LOCK, MIGRATIONS } from "./schema.js";

/** Runs on its own connection: a migration may take longer than a request may. */
export async function migrate(url: string): Promise<void> {
  const pool = connect(url, { max: 1, statementTimeoutMs: 0 });
  try {
    const [{ encoding }] = await pool`SELECT current_setting('server_encoding') AS encoding`;
    if (encoding !== "UTF8") throw new Error(`The Postgres database must use the UTF8 encoding, not ${encoding}`);

    await pool.begin((tx) => applyMigrations(tx, console.log));
  } finally {
    await pool.close();
  }
}

/** Runs in the caller's transaction, so that `db check` can undo it. */
export async function applyMigrations(tx: SQL, log: (message: string) => void): Promise<void> {
  // Two processes that start together must not both create the tables.
  await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`;
  await tx`CREATE TABLE IF NOT EXISTS agent_fs_schema (version INTEGER NOT NULL)`;
  const [{ version }] = await tx`SELECT coalesce(max(version), 0) AS version FROM agent_fs_schema`;
  if (version > MIGRATIONS.length) {
    throw new Error(`This database was created by a newer agent-fs (schema ${version}, this one knows ${MIGRATIONS.length})`);
  }
  if (version === MIGRATIONS.length) return;
  if (version === 0) await requireVectorExtension(tx);
  else log(`Upgrading the Postgres schema from version ${version} to ${MIGRATIONS.length}. This can take minutes.`);
  for (const migration of MIGRATIONS.slice(version)) await tx.unsafe(migration);
  await tx`DELETE FROM agent_fs_schema`;
  await tx`INSERT INTO agent_fs_schema (version) VALUES (${MIGRATIONS.length})`;
}

export async function requireVectorExtension(tx: SQL): Promise<void> {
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
