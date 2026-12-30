// Child process for sql-limits.test.ts: prints DuckDB's default memory limit, then one JSON line per query.
import { Database } from "bun:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { createTestContext } from "../../../test-utils.js";
import { sql } from "../../sql.js";
import { writeRaw } from "../../write.js";

const conn = await (await DuckDBInstance.create(":memory:")).connect();
const defaults = await conn.runAndReadAll("SELECT current_setting('memory_limit') AS memory");
console.log(JSON.stringify(defaults.getRowObjectsJson()[0]));

const { ctx } = await createTestContext();
// About 200 MB as a table. SQLite does not store the default of an added column, so the file takes 1 MB.
for (const [path, columns, rows] of [["/small.db", 1, 10], ["/wide.db", 200, 122_880]] as const) {
  const db = new Database(":memory:");
  db.run("CREATE TABLE t (id INTEGER)");
  db.run(`INSERT INTO t WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${rows}) SELECT i FROM s`);
  for (let i = 0; i < columns; i++) db.run(`ALTER TABLE t ADD COLUMN c${i} INTEGER DEFAULT 1`);
  await writeRaw(ctx, { path, bytes: db.serialize() });
  const line = await sql(ctx, { query: "SELECT count(*) AS n FROM d.t", tables: { d: path } }).then((r) => r.rows, (err) => err);
  console.log(JSON.stringify(line));
}
