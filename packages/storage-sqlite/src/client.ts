import type { Database, SQLQueryBindings } from "bun:sqlite";
import {
  ConstraintError,
  FifoLock,
  type Connection,
  type Driver,
  type ExecuteMode,
  type SqlParam,
  type SqlResult,
} from "@/storage";

const CONSTRAINT_KINDS = {
  SQLITE_CONSTRAINT_UNIQUE: "unique",
  SQLITE_CONSTRAINT_PRIMARYKEY: "unique",
  SQLITE_CONSTRAINT_FOREIGNKEY: "foreign-key",
  SQLITE_CONSTRAINT_NOTNULL: "not-null",
  SQLITE_CONSTRAINT_CHECK: "check",
} as const;

function executeNow(sqlite: Database, sql: string, params: readonly SqlParam[], mode: ExecuteMode): SqlResult {
  // `query()` returns the statement compiled the last time. Safe to share: it runs to the end here.
  const statement = sqlite.query(sql);
  const binds = params as SQLQueryBindings[];
  if (mode === "run") return { rows: [], columns: [], changes: statement.run(...binds).changes };
  const rows = statement.values(...binds) ?? [];
  return {
    rows,
    get columns() {
      return statement.columnNames;
    },
    changes: 0,
  };
}

/**
 * One connection shared by every request. bun:sqlite runs each statement
 * synchronously, but a transaction spans several event-loop turns, so its
 * caller holds the lock from BEGIN to COMMIT and other statements queue behind.
 */
export class SqliteDriver implements Driver {
  readonly engine = "sqlite";
  private readonly lock = new FifoLock();
  private readonly connection: Connection;

  constructor(private readonly sqlite: Database) {
    this.connection = { execute: async (sql, params, mode) => executeNow(sqlite, sql, params, mode) };
  }

  /** Takes the write lock up front: a read-then-write transaction cannot fail with SQLITE_BUSY half way. */
  begin(): string {
    return "BEGIN IMMEDIATE";
  }

  withConnection<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
    return this.lock.run(() => fn(this.connection));
  }

  execute(sql: string, params: readonly SqlParam[], mode: ExecuteMode): Promise<SqlResult> {
    return this.lock.run(() => executeNow(this.sqlite, sql, params, mode));
  }

  /** `busy_timeout` already waited for another process's lock. */
  isRetryable(): boolean {
    return false;
  }

  mapError(error: unknown): unknown {
    const code = (error as { code?: string } | null)?.code as keyof typeof CONSTRAINT_KINDS;
    const kind = CONSTRAINT_KINDS[code];
    return kind && error instanceof Error && !(error instanceof ConstraintError)
      ? new ConstraintError(kind, error.message, { cause: error })
      : error;
  }

  close(): Promise<void> {
    return this.lock.run(() => this.sqlite.close());
  }
}
