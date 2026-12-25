import type { Connection, DB, SearchReport } from "@/storage";
import { recordSql, withSpan } from "../otel.js";

/**
 * Reports every statement and index query of `db`. It passes on the text of a
 * statement, where values are still placeholders, and never the values. Not
 * reported as statements: SQL the SQLite package runs on its connection itself,
 * for an index query or an upgrade.
 */
export function traceDatabase<T extends DB>(db: T): T {
  const { client: { driver }, engine, search } = db;

  const timed = (conn: Connection): Connection => ({
    async execute(sql, params, mode) {
      const start = performance.now();
      try {
        const result = await conn.execute(sql, params, mode);
        recordSql(engine, sql, start);
        return result;
      } catch (error) {
        recordSql(engine, sql, start, error);
        throw error;
      }
    },
  });
  const withConnection = driver.withConnection.bind(driver);
  driver.withConnection = (fn) => withConnection((conn) => fn(timed(conn)));
  // On SQLite through the connection: the time is then the statement's own, without the wait for
  // another request's transaction. The Postgres pool runs statements side by side, so leave it to that.
  driver.execute =
    engine === "sqlite"
      ? (sql, params, mode) => driver.withConnection((conn) => conn.execute(sql, params, mode))
      : timed({ execute: driver.execute.bind(driver) }).execute;

  const query = <R>(kind: "fts" | "vector", run: (report: SearchReport) => Promise<R>) =>
    withSpan(
      `search ${kind}`,
      (span) =>
        run(({ onWorker, queueMs, scanMs }) =>
          span.setAttributes({ "agentfs.search.worker": onWorker, "agentfs.search.queue_ms": queueMs, "agentfs.search.scan_ms": scanMs })
        ),
      { kind: "client", metric: "agentfs.search.duration", childOnly: true, attributes: { "agentfs.search.kind": kind } }
    );
  const keywordSearch = search.keywordSearch.bind(search);
  const nearestChunks = search.nearestChunks.bind(search);
  search.keywordSearch = (params, signal) => query("fts", (report) => keywordSearch(params, signal, report));
  search.nearestChunks = (params, signal) => query("vector", (report) => nearestChunks(params, signal, report));
  return db;
}
