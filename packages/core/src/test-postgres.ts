import { SQL } from "bun";
import { afterAll, afterEach, beforeEach } from "bun:test";
import { connect, openPostgresDatabase, PostgresDatabase, PostgresDriver } from "@/storage-postgres";

/**
 * Gives every test its own Postgres database, copied from a template. They
 * need a throwaway server: AGENT_FS_TEST_POSTGRES_URL.
 */
export function postgresTestDatabases(serverUrl: string): () => PostgresDatabase {
  const admin = new SQL(serverUrl, { max: 1 });
  const prefix = `afs_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const databaseUrl = (name: string) => Object.assign(new URL(serverUrl), { pathname: `/${name}` }).href;
  const opened: PostgresDatabase[] = [];
  const names: string[] = [];

  let template: Promise<string> | undefined;
  const createTemplate = async () => {
    const name = `${prefix}_template`;
    await admin`CREATE DATABASE ${admin(name)}`;
    names.push(name);
    await (await openPostgresDatabase(databaseUrl(name))).close();
    return name;
  };
  const create = async (name: string) => {
    await admin`CREATE DATABASE ${admin(name)} TEMPLATE ${admin(await (template ??= createTemplate()))}`;
    names.push(name);
  };

  // A pool that is open but idle still uses up the server's max_connections. Close a test's pools
  // when the next test starts: its last afterEach has run by then. A database from beforeAll stays open.
  let testStart = 0;
  let testEnd = 0;
  beforeEach(async () => {
    await Promise.all(opened.slice(testStart, testEnd).map((db) => db.close()));
    testStart = testEnd = opened.length;
  });
  afterEach(() => {
    testEnd = opened.length;
  });

  afterAll(async () => {
    await Promise.all(opened.map((db) => db.close()));
    for (const name of names) await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
    await admin.close();
    // Each drop waits for a checkpoint, and a file can have fifty databases.
  }, 120_000);

  return () => {
    const name = `${prefix}_${opened.length}`;
    const db = new PostgresDatabase(new LazyDriver(databaseUrl(name), () => create(name)));
    opened.push(db);
    return db;
  };
}

/** Creates the database on the first statement, so that a test can open one without an await. */
class LazyDriver extends PostgresDriver {
  private ready: Promise<void> | undefined;

  constructor(url: string, private readonly create: () => Promise<void>) {
    super(connect(url, { max: 4, idleTimeout: 1 }));
  }

  override async withConnection<T>(...args: Parameters<PostgresDriver["withConnection"]>): Promise<T> {
    await (this.ready ??= this.create());
    return super.withConnection(...args) as Promise<T>;
  }

  override async execute(...args: Parameters<PostgresDriver["execute"]>) {
    await (this.ready ??= this.create());
    return super.execute(...args);
  }
}

/** For tests that need the address of an empty database. */
export async function withEmptyDatabase(run: (url: string, admin: SQL) => Promise<void>, options = ""): Promise<void> {
  const server = process.env.AGENT_FS_TEST_POSTGRES_URL!;
  const name = `afs_test_empty_${crypto.randomUUID().slice(0, 8)}`;
  const admin = new SQL(server, { max: 1 });
  await admin.unsafe(`CREATE DATABASE ${name} ${options}`);
  try {
    await run(Object.assign(new URL(server), { pathname: `/${name}` }).href, admin);
  } finally {
    await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.close();
  }
}
