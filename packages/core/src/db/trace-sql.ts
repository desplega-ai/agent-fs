import { Database, type Statement } from "bun:sqlite";
import { recordSql } from "../otel.js";

type Prepare = (sql: string, ...rest: unknown[]) => Statement;
type Run = (sql: string, ...params: unknown[]) => unknown;

// query() and transaction() prepare through this private method, not through prepare().
const PREPARE_OWNED = Object.getOwnPropertySymbols(Database.prototype).find((s) => s.description === "prepareOwned");

function timed<A extends unknown[], R>(sql: string, fn: (...args: A) => R): (...args: A) => R {
  return function (this: unknown, ...args) {
    const start = performance.now();
    try {
      const result = fn.apply(this, args);
      recordSql(sql, start);
      return result;
    } catch (error) {
      recordSql(sql, start, error);
      throw error;
    }
  };
}

/**
 * Report every statement that runs on this connection, drizzle's included. It
 * passes on the text given to prepare(), where values are still `?`, and never
 * `Statement.toString()`, which has them filled in.
 */
export function traceSql(sqlite: Database): void {
  const db = sqlite as unknown as Record<string | symbol, Prepare> & { run: Run; exec: Run };
  for (const key of PREPARE_OWNED ? ["prepare", PREPARE_OWNED] : ["prepare"]) {
    const prepare = db[key]!;
    db[key] = (sql, ...rest) => {
      const statement = prepare.call(db, sql, ...rest);
      for (const method of ["run", "get", "all", "values"] as const) {
        statement[method] = timed(sql, statement[method] as (...args: unknown[]) => any);
      }
      return statement;
    };
  }
  const run = db.run;
  db.run = db.exec = (sql, ...params) => timed(sql, run).call(db, sql, ...params);
}
