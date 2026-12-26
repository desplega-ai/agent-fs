import { AsyncLocalStorage } from "node:async_hooks";
import { TransactionClosedError } from "./errors.js";

export type Engine = "sqlite" | "postgres";

export type SqlParam = string | number | bigint | boolean | null | Uint8Array;

/** `rows` are positional; `columns` names them. A statement run for its effect returns none. */
export interface SqlResult {
  rows: unknown[][];
  columns: string[];
  changes: number;
}

/** `run` executes for effect and reports `changes`; `rows` reads the result set. */
export type ExecuteMode = "run" | "rows";

export interface Connection {
  execute(sql: string, params: readonly SqlParam[], mode: ExecuteMode): Promise<SqlResult>;
}

export interface TransactionOptions {
  /**
   * For a transaction that writes every row its decisions rest on. Postgres
   * then retries it only when another one wrote the same row. By default it
   * also compares what was read, page by page, so parallel writes of
   * neighbouring paths retry each other. A nested call follows the outermost
   * one. No effect on SQLite, which runs one transaction at a time.
   */
  snapshot?: boolean;
  /**
   * A nested call runs as part of the open transaction, without a savepoint and
   * its two statements. For work whose failure no caller catches to carry on.
   */
  join?: boolean;
}

/** What an engine package supplies. Everything about transactions lives in {@link StorageClient}. */
export interface Driver {
  readonly engine: Engine;
  /** The statement that opens an outermost transaction. */
  begin(options: TransactionOptions): string;
  /** Runs `fn` with sole use of one connection. */
  withConnection<T>(fn: (conn: Connection) => Promise<T>): Promise<T>;
  /** One statement outside a transaction. */
  execute(sql: string, params: readonly SqlParam[], mode: ExecuteMode): Promise<SqlResult>;
  /** The error means the work lost a race, changed nothing and can run again. */
  isRetryable(error: unknown): boolean;
  /** Gives an engine error the shape callers match on (see errors.ts). */
  mapError(error: unknown): unknown;
  close(): Promise<void>;
}

/** Serves waiters in arrival order, so a stream of readers cannot starve a writer. */
export class FifoLock {
  private held = false;
  private readonly waiting: (() => void)[] = [];

  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.held) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.held = true;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      // The lock passes straight to the next waiter: `held` stays true.
      if (next) next();
      else this.held = false;
    }
  }
}

type Hook = () => void | Promise<void>;

/** One open transaction or savepoint. */
class Scope {
  state: "open" | "committing" | "committed" | "rolled-back" = "open";
  /** A statement holds this while it runs, a nested transaction while it is open. */
  readonly lock = new FifoLock();
  readonly hooks: Hook[] = [];
  /** First statement error. The scope cannot commit after it, even when the callback caught it. */
  failure: { error: unknown } | undefined;
  readonly settled: Promise<void>;
  settle!: () => void;
  readonly root: Scope;
  readonly depth: number;
  /** Retryable error of any statement in the whole transaction. Kept on the root. */
  retryable: { error: unknown } | undefined;

  constructor(readonly conn: Connection, readonly parent?: Scope) {
    this.root = parent?.root ?? this;
    this.depth = parent ? parent.depth + 1 : 0;
    this.settled = new Promise((resolve) => (this.settle = resolve));
  }
}

const MAX_ATTEMPTS = 16;
const BASE_BACKOFF_MS = 5;
const MAX_BACKOFF_MS = 1_000;

function backoffMs(attempt: number): number {
  return Math.random() * Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempt - 1));
}

/**
 * Runs statements and transactions on one engine.
 *
 * A call made while a transaction callback runs joins that transaction through
 * AsyncLocalStorage, so ops need no separate `tx` handle. A call from any other
 * request never does: on SQLite it waits for the shared connection, on Postgres
 * it uses another one.
 *
 * A callback can run more than once (Postgres loses serialization races), so it
 * must do nothing but database work. Everything else goes in `afterCommit`.
 */
export class StorageClient {
  private readonly scopes = new AsyncLocalStorage<Scope | undefined>();

  constructor(readonly driver: Driver) {}

  /** The open scope of the calling context. Throws when its transaction already rolled back. */
  private async current(): Promise<Scope | undefined> {
    let scope = this.scopes.getStore();
    while (scope) {
      if (scope.state === "rolled-back") throw new TransactionClosedError(scope.failure?.error);
      if (scope.state === "open") return scope;
      // Work that outlives its callback waits for the outcome, then runs one level up.
      if (scope.state === "committing") await scope.settled;
      else scope = scope.parent;
    }
    return undefined;
  }

  async execute(sql: string, params: readonly SqlParam[], mode: ExecuteMode): Promise<SqlResult> {
    for (;;) {
      const scope = await this.current();
      if (!scope) return this.retrying(() => this.driver.execute(sql, params, mode));
      const result = await scope.lock.run(async () => {
        // The transaction may have ended while this statement waited its turn.
        if (scope.state !== "open") return undefined;
        try {
          return await scope.conn.execute(sql, params, mode);
        } catch (error) {
          scope.failure ??= { error };
          if (this.driver.isRetryable(error)) scope.root.retryable ??= { error };
          throw this.driver.mapError(error);
        }
      });
      if (result) return result;
    }
  }

  /** Sole use of a connection outside the statement API, for engine-specific code only. */
  async withConnection<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
    const scope = await this.current();
    return scope ? scope.lock.run(() => fn(scope.conn)) : this.driver.withConnection(fn);
  }

  /**
   * Runs `fn` atomically. Nested calls become savepoints: only they can fail
   * without failing the transaction around them.
   */
  async transaction<T>(fn: () => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    const parent = await this.current();
    if (parent) {
      if (options.join) return fn();
      return parent.lock.run(async () => {
        if (parent.state !== "open") throw new TransactionClosedError(parent.failure?.error);
        const scope = new Scope(parent.conn, parent);
        // One savepoint at a time is open per level. Few names: Postgres keeps a prepared statement for each.
        const name = `sp${scope.depth}`;
        const value = await this.runScope(scope, fn, {
          begin: `SAVEPOINT ${name}`,
          commit: `RELEASE SAVEPOINT ${name}`,
          rollback: [`ROLLBACK TO SAVEPOINT ${name}`, `RELEASE SAVEPOINT ${name}`],
        });
        parent.hooks.push(...scope.hooks);
        return value;
      });
    }

    const { value, hooks } = await this.retrying(() =>
      this.driver.withConnection(async (conn) => {
        const scope = new Scope(conn);
        const value = await this.runScope(scope, fn, {
          begin: this.driver.begin(options),
          commit: "COMMIT",
          rollback: ["ROLLBACK"],
        });
        return { value, hooks: scope.hooks };
      })
    );
    for (const hook of hooks) this.runHook(hook);
    return value;
  }

  /**
   * Runs `fn` once the calling context's outermost transaction has committed,
   * and never when it (or the savepoint around the call) rolls back. Runs it
   * now when no transaction is open. A failing hook is logged, not thrown: the
   * commit has already happened.
   */
  afterCommit(fn: Hook): void {
    let scope = this.scopes.getStore();
    while (scope?.state === "committed") scope = scope.parent;
    if (!scope) this.runHook(fn);
    else if (scope.state !== "rolled-back") scope.hooks.push(fn);
  }

  close(): Promise<void> {
    return this.driver.close();
  }

  private runHook(hook: Hook): void {
    const report = (error: unknown) => console.error("[agent-fs] after-commit hook failed:", error);
    this.scopes.run(undefined, () => {
      try {
        void Promise.resolve(hook()).catch(report);
      } catch (error) {
        report(error);
      }
    });
  }

  private async runScope<T>(
    scope: Scope,
    fn: () => Promise<T>,
    sql: { begin: string; commit: string; rollback: string[] }
  ): Promise<T> {
    await scope.conn.execute(sql.begin, [], "run");
    try {
      const value = await this.scopes.run(scope, fn);
      // Taking the lock waits for a statement the callback started and did not await.
      await scope.lock.run(async () => {
        const failed = scope.root.retryable ?? scope.failure;
        if (failed) throw failed.error;
        scope.state = "committing";
        await scope.conn.execute(sql.commit, [], "run");
        scope.state = "committed";
      });
      return value;
    } catch (error) {
      await scope.lock.run(async () => {
        scope.state = "rolled-back";
        scope.failure ??= { error };
        for (const statement of sql.rollback) {
          // A dead connection or an engine-side rollback leaves nothing to undo.
          await scope.conn.execute(statement, [], "run").catch(() => {});
        }
      });
      // `fn` may have turned the engine's error into its own. The race still has to be retried.
      throw scope.root.retryable?.error ?? error;
    } finally {
      scope.settle();
    }
  }

  private async retrying<T>(attemptOnce: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await attemptOnce();
      } catch (error) {
        if (!this.driver.isRetryable(error) || attempt >= MAX_ATTEMPTS) throw this.driver.mapError(error);
        await Bun.sleep(backoffMs(attempt));
      }
    }
  }
}
