import { SQL } from "bun";
import {
  ConstraintError,
  type Connection,
  type Driver,
  type SqlParam,
  type SqlResult,
  type TransactionOptions,
} from "@/storage";

/** Requests past this many wait for a connection. Managed servers often allow about 100 in total. */
export const POOL_SIZE = 20;

const RETRYABLE = new Set([
  "40001", // serialization_failure
  "40P01", // deadlock_detected
]);

const CONSTRAINT_KINDS: Record<string, ConstraintError["kind"]> = {
  "23505": "unique",
  "23503": "foreign-key",
  "23502": "not-null",
  "23514": "check",
};

const OID_BOOL = 16;
const OID_INT8 = 20;
const OID_NUMERIC = 1700;

/** The fields Bun.SQL puts on a server error. `errno` is the SQLSTATE. */
interface PgError {
  errno?: string;
  detail?: string;
  table?: string;
  column?: string;
  constraint?: string;
}

/** What `values()` returns. Bun's types leave these fields out. */
type PgRows = unknown[][] & { count: number | null; statement?: { columns?: { name: string; type: number }[] } };

interface ConnectOptions {
  max?: number;
  statementTimeoutMs?: number;
  /** Seconds. 0 keeps a connection for ever, for one that holds a session lock. */
  idleTimeout?: number;
}

export function connect(url: string, { max = POOL_SIZE, statementTimeoutMs = 60_000, idleTimeout = 60 }: ConnectOptions = {}): SQL {
  return new SQL(url, {
    max,
    connectionTimeout: 10,
    idleTimeout,
    // A connection keeps every statement it prepared. A new one starts empty.
    maxLifetime: idleTimeout === 0 ? 0 : 30 * 60,
    connection: {
      application_name: "agent-fs",
      TimeZone: "UTC",
      // Compiling a plan costs more than any query here saves.
      jit: "off",
      statement_timeout: String(statementTimeoutMs),
      // A failover can drop a connection with no FIN: notice within half a minute.
      tcp_keepalives_idle: "10",
      tcp_keepalives_interval: "5",
      tcp_keepalives_count: "3",
      "hnsw.ef_search": "400",
      // Keep walking the graph until enough rows of the asked drive turn up.
      "hnsw.iterative_scan": "relaxed_order",
    },
  });
}

/** SQLite's encodings: no boolean type, and any integer as a number. */
function encode(param: SqlParam): unknown {
  if (typeof param === "string") return replaceNul(param);
  if (typeof param === "boolean") return param ? 1 : 0;
  // Bun binds a number outside int4 as a float, which Postgres refuses for a bigint column.
  if (typeof param === "number" && Number.isInteger(param) && (param | 0) !== param) return BigInt(param);
  return param;
}

/** Postgres text cannot hold a NUL character. */
export function replaceNul(text: string): string {
  return text.includes("\0") ? text.replaceAll("\0", "\uFFFD") : text;
}

function decode(rows: PgRows): SqlResult {
  const columns = rows.statement?.columns ?? [];
  columns.forEach(({ type }, i) => {
    if (type !== OID_INT8 && type !== OID_NUMERIC && type !== OID_BOOL) return;
    for (const row of rows) if (row[i] !== null) row[i] = Number(row[i]);
  });
  return { rows, columns: columns.map((column) => column.name), changes: rows.count ?? 0 };
}

async function run(handle: { unsafe: SQL["unsafe"] }, sql: string, params: readonly SqlParam[]): Promise<SqlResult> {
  return decode((await handle.unsafe(sql, params.map(encode)).values()) as unknown as PgRows);
}

/** Statements that answer nothing. A failed one also fails the next statement, or the COMMIT. */
const WITHOUT_ANSWER = /^(BEGIN|SAVEPOINT|RELEASE)\b/;

/**
 * Sends a statement that has no answer to wait for together with the next one,
 * so a transaction does not pay a network round trip for it.
 */
function pipelined(handle: SQL): Connection {
  let sent: Promise<unknown>[] = [];
  return {
    async execute(sql, params) {
      if (WITHOUT_ANSWER.test(sql)) {
        // Bun sends ahead only what it has prepared, and `unsafe` without parameters is not.
        const statement = handle(Object.defineProperty([sql], "raw", { value: [sql] }) as unknown as TemplateStringsArray).execute();
        statement.catch(() => {});
        sent.push(statement);
        return { rows: [], columns: [], changes: 0 };
      }
      const before = sent;
      sent = [];
      const result = run(handle, sql, params);
      result.catch(() => {});
      await Promise.all(before);
      return result;
    },
  };
}

/** A pool: statements outside a transaction run side by side, and a transaction holds one connection. */
export class PostgresDriver implements Driver {
  readonly engine = "postgres";

  constructor(private readonly pool: SQL) {}

  /**
   * SERIALIZABLE: of two transactions that each write what the other read, one gets 40001 and runs again.
   * REPEATABLE READ: the same, but only for two that write one row.
   */
  begin({ snapshot }: TransactionOptions): string {
    return `BEGIN ISOLATION LEVEL ${snapshot ? "REPEATABLE READ" : "SERIALIZABLE"}`;
  }

  async withConnection<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
    const reserved = await this.pool.reserve();
    try {
      return await fn(pipelined(reserved));
    } finally {
      reserved.release();
    }
  }

  execute(sql: string, params: readonly SqlParam[]): Promise<SqlResult> {
    return run(this.pool, sql, params);
  }

  isRetryable(error: unknown): boolean {
    return RETRYABLE.has((error as PgError | null)?.errno ?? "");
  }

  mapError(error: unknown): unknown {
    const pg = (error ?? {}) as PgError;
    const kind = CONSTRAINT_KINDS[pg.errno ?? ""];
    return kind ? new ConstraintError(kind, sqliteMessage(kind, pg), { cause: error }) : error;
  }

  close(): Promise<void> {
    return this.pool.close();
  }
}

/** SQLite's text for the same violation: callers and API clients match on it. */
function sqliteMessage(kind: ConstraintError["kind"], error: PgError): string {
  switch (kind) {
    case "unique": {
      const columns = /^Key \((.+?)\)=/.exec(error.detail ?? "")?.[1].split(", ");
      return `UNIQUE constraint failed: ${columns?.map((column) => `${error.table}.${column}`).join(", ") ?? error.constraint}`;
    }
    case "foreign-key":
      return "FOREIGN KEY constraint failed";
    case "not-null":
      return `NOT NULL constraint failed: ${error.table}.${error.column}`;
    case "check":
      return `CHECK constraint failed: ${error.constraint}`;
  }
}
