import { eq, fillPlaceholders, inArray, Placeholder, sql, type AnyColumn, type ExtractTablesWithRelations, type Query, type SQL } from "drizzle-orm";
import * as drizzleUtils from "drizzle-orm/utils";
import { BaseSQLiteDatabase, SQLitePreparedQuery, SQLiteSession } from "drizzle-orm/sqlite-core";
import type { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import type { SelectedFieldsOrdered } from "drizzle-orm/sqlite-core/query-builders/select.types";
import type { PreparedQueryConfig, SQLiteExecuteMethod } from "drizzle-orm/sqlite-core/session";
import type { Engine, SqlParam, StorageClient, TransactionOptions } from "./client.js";
import type { SearchStore } from "./search.js";
import type * as schema from "./schema.js";

type Schema = typeof schema;
type Tables = ExtractTablesWithRelations<Schema>;
type ResultMapper = (rows: unknown[][]) => unknown;

export interface RunResult {
  /** Rows the statement changed. */
  changes: number;
}

// Drizzle's own drivers use this; its type declaration is marked internal.
const mapResultRow = (drizzleUtils as unknown as {
  mapResultRow(fields: SelectedFieldsOrdered, row: unknown[], nullable?: Record<string, boolean>): unknown;
}).mapResultRow;

/** One drizzle query over a {@link StorageClient}. Engine errors pass through unwrapped: drizzle's wrapper puts the parameters in the message. */
class StorageQuery extends SQLitePreparedQuery<PreparedQueryConfig & { type: "async" }> {
  /** Set by drizzle's select builder. */
  joinsNotNullableMap?: Record<string, boolean>;

  constructor(
    private readonly client: StorageClient,
    query: Query,
    private readonly fields: SelectedFieldsOrdered | undefined,
    method: SQLiteExecuteMethod,
    private readonly mapper: ResultMapper | undefined
  ) {
    super("async", method, query);
  }

  private execSql(placeholders: Record<string, unknown> | undefined, mode: "run" | "rows") {
    return this.client.execute(
      this.query.sql,
      fillPlaceholders(this.query.params, placeholders ?? {}) as SqlParam[],
      mode
    );
  }

  async run(placeholders?: Record<string, unknown>): Promise<RunResult> {
    const { changes } = await this.execSql(placeholders, "run");
    return { changes };
  }

  /** Raw SQL gives objects keyed by column name, a query builder its mapped rows. */
  async all(placeholders?: Record<string, unknown>): Promise<unknown> {
    const { rows, columns } = await this.execSql(placeholders, "rows");
    if (this.mapper) return this.mapper(rows);
    const { fields } = this;
    if (fields) return rows.map((row) => mapResultRow(fields, row, this.joinsNotNullableMap));
    return rows.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]])));
  }

  async get(placeholders?: Record<string, unknown>): Promise<unknown> {
    const { rows, columns } = await this.execSql(placeholders, "rows");
    const row = rows[0];
    if (!row) return undefined;
    if (this.mapper) return this.mapper([row]);
    if (this.fields) return mapResultRow(this.fields, row, this.joinsNotNullableMap);
    return Object.fromEntries(columns.map((name, i) => [name, row[i]]));
  }

  async values(placeholders?: Record<string, unknown>): Promise<unknown[][]> {
    return (await this.execSql(placeholders, "rows")).rows;
  }

  /** @internal */
  isResponseInArrayMode(): boolean {
    return false;
  }
}

class StorageSession extends SQLiteSession<"async", RunResult, Schema, Tables> {
  constructor(private readonly client: StorageClient, dialect: SQLiteAsyncDialect) {
    super(dialect);
  }

  prepareQuery(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    method: SQLiteExecuteMethod,
    _arrayMode: boolean,
    mapper?: ResultMapper
  ) {
    return new StorageQuery(this.client, query, fields, method, mapper);
  }

  transaction(): never {
    throw new Error("Use StorageDatabase.transaction");
  }
}

type AsyncDatabase = BaseSQLiteDatabase<"async", RunResult, Schema, Tables>;

/** Drizzle's transaction hands out a second handle type; {@link StorageDatabase} replaces it. */
const DrizzleDatabase = BaseSQLiteDatabase as unknown as new (
  ...args: ConstructorParameters<typeof BaseSQLiteDatabase<"async", RunResult, Schema, Tables>>
) => Omit<AsyncDatabase, "transaction">;

/**
 * The one database handle ops use. Queries are written once, with drizzle or
 * its `sql` template, against the shared schema; the dialect and the client
 * underneath belong to the engine.
 */
export class StorageDatabase extends DrizzleDatabase {
  readonly search: SearchStore;
  readonly engine: Engine;

  constructor(
    readonly client: StorageClient,
    dialect: SQLiteAsyncDialect,
    createSearch: (db: StorageDatabase) => SearchStore
  ) {
    super("async", dialect, new StorageSession(client, dialect), undefined);
    this.engine = client.driver.engine;
    this.search = createSearch(this);
  }

  /**
   * Runs `fn` atomically; `tx` is this same handle. `fn` may run more than
   * once, so it does database work only and leaves the rest to `afterCommit`.
   * A statement that fails inside `fn` fails the transaction even when `fn`
   * catches the error: put a statement that may fail in a nested transaction.
   */
  transaction<T>(fn: (tx: this) => Promise<T>, options?: TransactionOptions): Promise<T> {
    return this.client.transaction(() => fn(this), options);
  }

  /** Runs `fn` after the surrounding transaction commits, or now when there is none. */
  afterCommit(fn: () => void | Promise<void>): void {
    this.client.afterCommit(fn);
  }

  close(): Promise<void> {
    return this.client.close();
  }

  /** `INDEXED BY name` after a table: SQLite plans without row statistics and can pick a worse index. */
  useIndex(name: string): SQL {
    return this.engine === "sqlite" ? sql`INDEXED BY ${sql.identifier(name)}` : sql``;
  }

  /**
   * `column = value` as a filter only, never as the reason to pick an index:
   * for a column that matches far more rows than the query's other conditions.
   */
  filterOnly(column: AnyColumn, value: string): SQL {
    // Postgres has row statistics and needs no hint. SQLite takes the unary +.
    return this.engine === "sqlite" ? sql`+${column} = ${value}` : eq(column, value);
  }

  /**
   * `column` is one of `values`, a list whose length varies. Postgres takes it
   * as one array: a list of parameters is a new statement for every length,
   * and each connection keeps every statement it ever prepared. SQLite takes at
   * most 32,766 parameters, so a long list goes in as one there too. A
   * prepared query passes a placeholder and fills it with {@link list}.
   */
  oneOf(column: AnyColumn, values: readonly (string | number)[] | Placeholder): SQL {
    if (this.engine === "sqlite" && Array.isArray(values) && values.length <= 1_000) return inArray(column, values);
    const list = values instanceof Placeholder ? values : this.list(values);
    return this.engine === "postgres"
      ? sql`${column} = ANY(${list})`
      : sql`${column} IN (SELECT value FROM json_each(${list}))`;
  }

  /** The values of a {@link oneOf} as one parameter. */
  list(values: readonly (string | number)[]): string {
    return this.engine === "postgres" ? arrayLiteral(values) : JSON.stringify(values);
  }

  /**
   * The strings of a {@link list} as a table with one column, `value`, for a
   * query that runs a subquery for each of them.
   */
  eachOf(values: Placeholder): SQL {
    return this.engine === "postgres" ? sql`unnest(${values}::text[]) AS list(value)` : sql`json_each(${values})`;
  }

  /** SQLite's LIKE, which ignores ASCII case, with `\` as the escape character. */
  like(column: AnyColumn | SQL, pattern: string): SQL {
    return this.engine === "sqlite"
      ? sql`${column} LIKE ${pattern} ESCAPE '\\'`
      : sql`${column} ILIKE ${pattern} ESCAPE '\\'`;
  }

  /** `column` starts with the literal `prefix`, ignoring ASCII case. */
  hasPrefix(column: AnyColumn | SQL, prefix: string): SQL {
    return this.like(column, likePrefix(prefix));
  }
}

/** The {@link StorageDatabase.like} pattern for a literal prefix. */
export function likePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (char) => "\\" + char) + "%";
}

/** A Postgres array as text. */
export function arrayLiteral(values: readonly (string | number | null)[]): string {
  const item = (value: string | number | null) =>
    typeof value === "string" ? `"${value.replace(/["\\]/g, "\\$&")}"` : value === null ? "NULL" : value;
  return `{${values.map(item).join(",")}}`;
}

/** The tables that have a `rowid` column on Postgres. SQLite gives every table a hidden one. */
type TableWithRowid = typeof schema.drives | typeof schema.orgMembers | typeof schema.comments | typeof schema.events | typeof schema.webhookSubscriptions;

/** Rows in the order they were inserted, to break ties: created_at has a resolution of one second. */
export function creationOrder(table: TableWithRowid): SQL {
  return sql`${table}.rowid`;
}

export type DB = StorageDatabase;
