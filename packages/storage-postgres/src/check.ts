import type { SQL, TransactionSQL } from "bun";
import { connect, POOL_SIZE } from "./client.js";
import { applyMigrations, requireVectorExtension } from "./migrate.js";
import { POSTGRES_ONLY_TABLES, SERVER_LOCK } from "./schema.js";

/** One requirement of `agent-fs db check`. */
export interface Check {
  status: "pass" | "warn" | "fail";
  name: string;
  detail: string;
  fix?: string;
}

/** The pool, and the session that holds the server lock. */
const SERVER_CONNECTIONS = POOL_SIZE + 1;
const TESTED_VERSIONS = [17, 18];
/** The network then adds 100 ms to a write. */
const SLOW_ROUND_TRIP_MS = 5;

interface Server {
  /** Quoted where SQL needs it, as the database name. */
  role: string;
  database: string;
  readOnly: boolean;
  version: string;
  major: number;
  encoding: string;
  allowed: number;
  reserved: number;
  used: number;
  /** After the limits of the role and the database too. */
  free: number;
}

/**
 * Checks what a move to this database needs. It creates the extension and the
 * tables in a transaction that it always rolls back: only that proves the
 * rights, because managed servers have rules of their own for extensions.
 *
 * `tables` are the ones that `db copy` fills.
 */
export async function checkPostgres(url: string, tables: Iterable<string>): Promise<Check[]> {
  const session = connect(url, { max: 1 });
  const second = connect(url, { max: 1 });
  try {
    let server: Server;
    try {
      server = await readServer(session);
    } catch (error) {
      return [connectionFailure(error)];
    }
    if (server.readOnly) {
      return [{ status: "fail", name: "Connection", detail: "the server is read-only. The other Postgres checks need to write", fix: "Use the address of the primary server, not of a replica" }];
    }
    const { role, database, version, major, encoding, allowed, reserved, used, free } = server;
    const tested = TESTED_VERSIONS.includes(major);
    return [
      { status: "pass", name: "Connection", detail: `role ${role}, database ${database}` },
      {
        status: tested ? "pass" : "warn",
        name: "Server version",
        detail: version,
        fix: tested ? undefined : `agent-fs is tested on Postgres ${TESTED_VERSIONS.join(" and ")}. Use one of them for a new server`,
      },
      {
        status: encoding === "UTF8" ? "pass" : "fail",
        name: "Encoding",
        detail: encoding,
        fix: encoding === "UTF8" ? undefined : `CREATE DATABASE <name> OWNER ${role} ENCODING 'UTF8' TEMPLATE template0;`,
      },
      ...(await trySetup(session, server, new Set(tables))),
      {
        status: free >= SERVER_CONNECTIONS ? "pass" : "fail",
        name: "Free connections",
        detail: `${free}, and agent-fs uses up to ${SERVER_CONNECTIONS} (max_connections ${allowed}, ${reserved} reserved, ${used} in use)`,
        fix: free >= SERVER_CONNECTIONS ? undefined : `Raise max_connections or the CONNECTION LIMIT of ${role} or ${database}, or close connections of other programs`,
      },
      await checkSession(session, second),
      await checkRoundTrip(session),
    ];
  } finally {
    await Promise.all([session.close(), second.close()]);
  }
}

function connectionFailure(error: unknown): Check {
  const detail = (error as Error).message;
  return {
    status: "fail",
    name: "Connection",
    detail: `${detail}. The other Postgres checks need a connection`,
    fix: /startup parameter/i.test(detail)
      ? "This is a connection pooler. Use the address of the Postgres server itself"
      : "Check the host, port, user, password and database in AGENT_FS_DATABASE_URL, and that the server accepts this machine",
  };
}

async function readServer(session: SQL): Promise<Server> {
  // A role without pg_read_all_stats sees the sessions of others, but not their backend_type.
  const [server] = await session`
    WITH used AS (
      SELECT count(*)::int AS total,
        (count(*) FILTER (WHERE usename = current_user))::int AS by_role,
        (count(*) FILTER (WHERE datname = current_database()))::int AS by_database
      FROM pg_stat_activity
      WHERE datid IS NOT NULL AND coalesce(backend_type, 'client backend') = 'client backend' AND pid <> pg_backend_pid()
    ), server AS (
      SELECT current_setting('max_connections')::int AS allowed,
        current_setting('superuser_reserved_connections')::int + coalesce(current_setting('reserved_connections', true)::int, 0) AS reserved
    )
    SELECT quote_ident(current_user) AS role, quote_ident(current_database()) AS database,
      current_setting('transaction_read_only') = 'on' AS "readOnly",
      current_setting('server_version') AS version, current_setting('server_version_num')::int / 10000 AS major,
      current_setting('server_encoding') AS encoding, allowed, reserved, total AS used,
      greatest(0, least(
        allowed - reserved - total,
        (SELECT rolconnlimit - by_role FROM pg_roles WHERE rolname = current_user AND rolconnlimit >= 0),
        (SELECT datconnlimit - by_database FROM pg_database WHERE datname = current_database() AND datconnlimit >= 0)
      )) AS free
    FROM server, used`;
  return server;
}

/** The checks that need a try: pgvector, the right to create tables, and an empty target. */
async function trySetup(session: SQL, { role, database }: Server, tables: Set<string>): Promise<Check[]> {
  const checks: Check[] = [];
  const undo = new Error("undo");
  await session.begin(async (tx) => {
    // Never wait long for, or make others wait for, a database that is in use.
    await tx`SET LOCAL lock_timeout = '5s'`;
    const { value: refused, error } = await attempt(tx, (step) => targetProblem(step, tables));
    const target = error ? problem(error.message) : refused;

    const vector = await attempt(tx, async (step) => {
      await requireVectorExtension(step);
      return (await step`SELECT extversion FROM pg_extension WHERE extname = 'vector'`)[0].extversion as string;
    });
    checks.push(vector.error ? vectorFailure(vector.error, database) : { status: "pass", name: "pgvector", detail: vector.value! });

    // The real tables need the vector type, and may not touch a database that is in use.
    const created = await attempt(tx, async (step) => {
      if (vector.error || target) await step`CREATE TABLE agent_fs_check (n INTEGER)`;
      else await applyMigrations(step, () => {});
    });
    checks.push(created.error
      ? {
          status: "fail",
          name: "Create tables",
          detail: created.error.message,
          fix: denied(created.error) ? `An administrator runs: ALTER DATABASE ${database} OWNER TO ${role};` : NEW_DATABASE,
        }
      : { status: "pass", name: "Create tables", detail: `${role} can create them` });

    checks.push(target ?? { status: "pass", name: "Empty target", detail: "no rows" });
    throw undo;
  }).catch((error) => {
    if (error !== undo) throw error;
  });
  return checks;
}

/** Runs one step that may fail without ending the transaction. */
async function attempt<T>(tx: TransactionSQL, step: (tx: SQL) => Promise<T>): Promise<{ value?: T; error?: Error }> {
  try {
    return { value: await tx.savepoint(step) as T };
  } catch (error) {
    return { error: error as Error };
  }
}

const denied = (error: Error) => (error as { errno?: string }).errno === "42501";

function vectorFailure(error: Error, database: string): Check {
  // Without a cause, the extension is there and too old.
  const cause = error.cause as Error | undefined;
  let fix = "Install pgvector 0.8 or newer on the server, for example with the package postgresql-18-pgvector or the image pgvector/pgvector:pg18";
  if (!cause) fix = `Update pgvector on the server. If database ${database} has the extension already, an administrator then runs there: ALTER EXTENSION vector UPDATE;`;
  else if (denied(cause)) fix = `An administrator runs in database ${database}: CREATE EXTENSION vector;`;
  return { status: "fail", name: "pgvector", detail: (cause ?? error).message, fix };
}

const NEW_DATABASE = "Use a new database for agent-fs alone";
const problem = (detail: string, fix = NEW_DATABASE): Check => ({ status: "fail", name: "Empty target", detail, fix });

/** What `db copy` would refuse: rows, tables of another program, or a running server. */
async function targetProblem(tx: SQL, tables: Set<string>): Promise<Check | undefined> {
  const found: string[] = (await tx`
    SELECT relname FROM pg_class
    WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY relname`
  ).map(({ relname }: { relname: string }) => relname);
  const ours = found.includes("agent_fs_schema");
  const foreign = found.filter((name) => !ours || (!tables.has(name) && !POSTGRES_ONLY_TABLES.includes(name)));
  if (foreign.length > 0) {
    const more = foreign.length > 5 ? ` and ${foreign.length - 5} more` : "";
    return problem(`the schema has tables or views of another program: ${foreign.slice(0, 5).join(", ")}${more}`);
  }
  for (const table of found) {
    if (table !== "agent_fs_schema" && (await tx`SELECT 1 FROM ${tx(table)} LIMIT 1`).length > 0) {
      return problem(`${table} has rows`);
    }
  }
  // Shared: two checks may run at once, and only a server holds it alone.
  const [{ free }] = await tx`SELECT pg_try_advisory_xact_lock_shared(${SERVER_LOCK}) AS free`;
  if (!free) return problem("an agent-fs server uses this database", "Stop that server, or use a new database");
}

/**
 * Two open sessions always have two server processes, and get the settings that `connect` sends.
 * A pooler can share one process between sessions, or drop the settings.
 */
export async function checkSession(first: SQL, second: SQL): Promise<Check> {
  const name = "Direct connection";
  const fix = "Use the address of the Postgres server itself, not of the pooler";
  const seen = [new Set<number>(), new Set<number>()];
  // The first session asks twice in a row: a pooler that rotates two processes then gives it both.
  for (let i = 0; i < 5; i++) {
    for (const [n, session] of [[0, first], [0, first], [1, second]] as const) seen[n].add((await session`SELECT pg_backend_pid() AS pid`)[0].pid);
  }
  if (new Set([...seen[0], ...seen[1]]).size !== 2 || seen[0].size !== 1 || seen[1].size !== 1) {
    const detail = "sessions share server processes: this is a pooler in transaction mode. The lock that keeps a second agent-fs server out does not work there";
    return { status: "fail", name, detail, fix };
  }
  const [{ setting }] = await first`SELECT current_setting('hnsw.iterative_scan', true) AS setting`;
  if (setting !== "relaxed_order") {
    return { status: "fail", name, detail: "a pooler drops the settings that agent-fs sends when it connects. Vector search needs them", fix };
  }
  return { status: "pass", name, detail: "each session has its own server process" };
}

async function checkRoundTrip(session: SQL): Promise<Check> {
  const times: number[] = [];
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    await session`SELECT 1`;
    times.push(performance.now() - start);
  }
  const ms = times.sort((a, b) => a - b)[10];
  const slow = ms >= SLOW_ROUND_TRIP_MS;
  return {
    status: slow ? "warn" : "pass",
    name: "Round trip",
    detail: `${ms.toFixed(2)} ms. A read waits about ${(ms * 5).toFixed(1)} ms for the network (5 round trips), a write about ${(ms * 20).toFixed(1)} ms (20)`,
    fix: slow ? "Run the database close to the agent-fs server, in the same region or on the same machine" : undefined,
  };
}
