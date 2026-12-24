import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { SQLiteAsyncDialect, type SQLiteInsertConfig } from "drizzle-orm/sqlite-core";

/**
 * Drizzle's SQLite SQL runs on Postgres as it is, but for the parameter
 * markers, the NULL it writes for an id that the database should choose, and
 * the table names in a conflict target.
 */
export class PostgresDialect extends SQLiteAsyncDialect {
  override escapeParam(index: number): string {
    return `$${index + 1}`;
  }

  override buildInsertQuery(config: SQLiteInsertConfig) {
    const { table, values } = config;
    if (Array.isArray(values)) {
      for (const [name, column] of Object.entries(getTableColumns(table))) {
        if (!("autoIncrement" in column && column.autoIncrement)) continue;
        for (const row of values as Record<string, unknown>[]) row[name] ??= sql`default`;
      }
    }
    return super.buildInsertQuery(config);
  }

  override sqlToQuery(query: SQL, invokeSource?: "indexes") {
    const built = super.sqlToQuery(query, invokeSource);
    built.sql = built.sql.replace(/ on conflict \([^()]*\)/, (target) => target.replace(/"[^"]*"\./g, ""));
    return built;
  }
}
