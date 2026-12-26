import { StorageClient, StorageDatabase } from "@/storage";
import { connect, PostgresDriver } from "./client.js";
import { PostgresDialect } from "./dialect.js";
import { migrate } from "./migrate.js";
import { SERVER_LOCK } from "./schema.js";
import { PostgresSearch } from "./search.js";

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

export { checkPostgres, type Check } from "./check.js";
export { copyToPostgres } from "./copy.js";
export { connect, PostgresDriver } from "./client.js";
