// Child process for sql-limits.test.ts: prints one JSON line per query, the rows or the error.
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { createTestContext } from "../../../test-utils.js";
import { sql } from "../../sql.js";
import { writeRaw } from "../../write.js";

// 80 MB as a table, far less as a Parquet file.
const file = join(process.cwd(), "big.parquet");
const conn = await (await DuckDBInstance.create(":memory:")).connect();
await conn.run(`COPY (SELECT i % 10 AS v FROM range(10000000) t(i)) TO '${file}' (FORMAT parquet)`);

const { ctx } = await createTestContext();
await writeRaw(ctx, { path: "/big.parquet", bytes: await Bun.file(file).bytes() });
for (const query of [
  "SELECT count(*) AS n FROM '/big.parquet'",
  "SELECT md5(i::VARCHAR) AS h FROM range(2000000) t(i) ORDER BY h",
  "SELECT 1 AS n",
]) {
  const line = await sql(ctx, { query }).then((r) => r.rows, (err) => err);
  console.log(JSON.stringify(line));
}
