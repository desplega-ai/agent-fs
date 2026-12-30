// Child process for sql-limits.test.ts: runs one query and prints how much memory it took at its peak, and after it.
import { readFileSync } from "node:fs";
import { createTestContext } from "../../../test-utils.js";
import { sql } from "../../sql.js";

const memoryMiB = (field: "VmHWM" | "VmRSS") =>
  Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync("/proc/self/status", "utf8"))![1]) / 1024;

const { ctx } = await createTestContext();
// Loads DuckDB, which is not part of the measurement.
await sql(ctx, { query: "SELECT 1 AS n" });
const before = memoryMiB("VmHWM");
let result: { rowCount: number; truncated: boolean } | { error: string };
try {
  const { rowCount, truncated } = await sql(ctx, { query: process.argv[2], maxRows: Number(process.argv[3]) });
  result = { rowCount, truncated };
} catch (err) {
  result = { error: err instanceof Error ? err.message : String(err) };
}
console.log(
  JSON.stringify({ ...result, peakMiB: memoryMiB("VmHWM") - before, keptMiB: memoryMiB("VmRSS") - before })
);
