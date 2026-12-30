import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestContext } from "../../test-utils.js";
import { sql } from "../sql.js";
import { ValidationError } from "../../errors.js";
import { write } from "../write.js";
import { spyOn } from "bun:test";

const MiB = 1024 * 1024;

afterEach(() => {
  delete process.env.AGENT_FS_SQL_MAX_RESULT_BYTES;
  delete process.env.AGENT_FS_SQL_MAX_CONCURRENT;
  delete process.env.AGENT_FS_SQL_MAX_TOTAL_BYTES;
  delete process.env.AGENT_FS_SQL_TIMEOUT_MS;
});

describe("sql op result size", () => {
  test("a small computed result is returned in full", async () => {
    const { ctx } = await createTestContext();
    const res = await sql(ctx, {
      query: "SELECT i, repeat('x', 100) AS v FROM range(5) t(i)",
      maxRows: 10,
    });
    expect(res.rowCount).toBe(5);
    expect(res.truncated).toBe(false);
    expect((res.rows[0].v as string).length).toBe(100);
  });

  test("large computed values are truncated to the result size limit", async () => {
    const { ctx } = await createTestContext();
    // 10 rows x 8 MiB of computed text = 80 MiB of values, no bound files.
    // Row count is well under maxRows, so only a byte budget can bound it.
    let res: Awaited<ReturnType<typeof sql>> | null = null;
    try {
      res = await sql(ctx, {
        query: `SELECT i, repeat('x', ${8 * MiB}) AS v FROM range(10) t(i)`,
        maxRows: 10,
      });
    } catch (err) {
      // Rejecting the query with a clean validation error is also bounded.
      expect(err).toBeInstanceOf(ValidationError);
      return;
    }
    const bytes = JSON.stringify(res.rows).length;
    expect(bytes).toBeLessThanOrEqual(32 * MiB);
    expect(res.truncated).toBe(true);
  });

  test("escaped and multi-byte characters count toward the limit", async () => {
    process.env.AGENT_FS_SQL_MAX_RESULT_BYTES = String(MiB);
    const { ctx } = await createTestContext();
    // Each value is 64 KiB of characters but about 384 KiB of JSON (\u0001).
    for (const ch of ["chr(1)", "'€'"]) {
      const res = await sql(ctx, {
        query: `SELECT i, repeat(${ch}, ${64 * 1024}) AS v FROM range(20) t(i)`,
        maxRows: 20,
      });
      expect(Buffer.byteLength(JSON.stringify(res.rows))).toBeLessThanOrEqual(MiB);
      expect(res.truncated).toBe(true);
    }
  });

  test("a single row over the limit is rejected", async () => {
    process.env.AGENT_FS_SQL_MAX_RESULT_BYTES = "1000";
    const { ctx } = await createTestContext();
    await expect(sql(ctx, { query: "SELECT repeat('x', 5000) AS v" })).rejects.toThrow(
      /result size limit/
    );
  });

  test.each([
    // [1, 1, 1] takes 2 + 3 * 9 bytes, the column name 1 + 4.
    ["a list", "[1, 1, 1]", 34],
    ["a struct", "{'ab': 1, 'c': [1]}", 37],
    ["a struct with a field that no object can hold", "{'__proto__': 'long text', 'ab': 1, 'c': [1]}", 37],
    ["a list of lists", "[[1], [1, 1]]", 40],
  ])("the size of %s counts to the byte", async (_, value, size) => {
    const { ctx } = await createTestContext();
    process.env.AGENT_FS_SQL_MAX_RESULT_BYTES = String(size);
    expect((await sql(ctx, { query: `SELECT ${value} AS v` })).rowCount).toBe(1);
    process.env.AGENT_FS_SQL_MAX_RESULT_BYTES = String(size - 1);
    await expect(sql(ctx, { query: `SELECT ${value} AS v` })).rejects.toThrow(/result size limit/);
  });

  test("a huge list is converted in steps, and only up to the limit", async () => {
    const { ctx } = await createTestContext();
    const turns = spyOn(globalThis, "setImmediate");
    try {
      // 9 bytes an item: about 900 KB, with a turn for other requests every 64 KB.
      const res = await sql(ctx, { query: "SELECT range(100000) AS r" });
      expect((res.rows[0].r as number[]).at(-1)).toBe(99_999);
      expect(turns.mock.calls.length).toBeGreaterThanOrEqual(10);

      turns.mockClear();
      process.env.AGENT_FS_SQL_MAX_RESULT_BYTES = String(MiB / 2);
      await expect(sql(ctx, { query: "SELECT range(1000000) AS r" })).rejects.toThrow(/result size limit/);
      expect(turns.mock.calls.length).toBeLessThan(10);
    } finally {
      turns.mockRestore();
    }
  });
});

describe("sql op column size", () => {
  // The type of a column of this ENUM is about 620 KB of text. The limit is 1 MiB.
  const type = "CREATE TYPE e AS ENUM (SELECT lpad(i::VARCHAR, 100, 'x') FROM range(6000) t(i)); ";

  test("a long column type under the limit is returned in full", async () => {
    const { ctx } = await createTestContext();
    const res = await sql(ctx, { query: `${type} SELECT NULL::e AS a, NULL::e::VARCHAR AS b, NULL::e::VARCHAR AS c` });
    expect(res.columns[0].type.length).toBeGreaterThan(600_000);
    expect(res.columns.slice(1).map((c) => c.type)).toEqual(["VARCHAR", "VARCHAR"]);
  });

  test.each([
    ["columns", "NULL::e AS a, NULL::e AS b"],
    ["a list and an array", "NULL::e[] AS a, NULL::e[2] AS b"],
    ["a struct", "NULL::STRUCT(a e, b e) AS a"],
    ["a row", "row(NULL::e, NULL::e) AS a"],
    ["a map", "NULL::MAP(e, e) AS a"],
    ["a union", "NULL::UNION(a e, b e) AS a"],
    ["a long name", `1 AS "${"n".repeat(MiB)}"`],
  ])("%s over the limit: refused", async (_, columns) => {
    const { ctx } = await createTestContext();
    await expect(sql(ctx, { query: `${type} SELECT ${columns}` })).rejects.toThrow(
      "The column names and types exceed the size limit (1048576 bytes)"
    );
  });
});

describe("sql op concurrency", () => {
  test("queries beyond the concurrency limit are rejected", async () => {
    process.env.AGENT_FS_SQL_MAX_CONCURRENT = "1";
    const { ctx } = await createTestContext();
    const first = sql(ctx, { query: "SELECT 1 AS n" });
    await expect(sql(ctx, { query: "SELECT 2 AS n" })).rejects.toThrow(
      /Too many SQL queries running/
    );
    expect((await first).rows).toEqual([{ n: 1 }]);
    // The slot is released once the running query finishes.
    expect((await sql(ctx, { query: "SELECT 3 AS n" })).rows).toEqual([{ n: 3 }]);
  });
});

describe("sql op glob listing deadline", () => {
  test("a stalled glob listing times out and frees its slot", async () => {
    process.env.AGENT_FS_SQL_MAX_CONCURRENT = "4";
    process.env.AGENT_FS_SQL_TIMEOUT_MS = "100";
    const { ctx } = await createTestContext();
    const realList = ctx.s3.listObjects.bind(ctx.s3);
    // Storage never answers the listing, as a hung S3 page would.
    ctx.s3.listObjects = () => new Promise(() => {});
    const stalled = [1, 2, 3, 4].map((i) =>
      sql(ctx, { query: `SELECT count(*) FROM '/lake${i}/*.csv'` })
    );
    const settled = await Promise.allSettled(stalled);
    for (const r of settled) {
      expect(r.status).toBe("rejected");
      expect(String((r as PromiseRejectedResult).reason)).toMatch(/Query timed out after 100ms/);
    }
    ctx.s3.listObjects = realList;
    // Every slot came back: a new query runs instead of "Too many SQL queries running".
    expect((await sql(ctx, { query: "SELECT 1 AS n" })).rows).toEqual([{ n: 1 }]);
  });
});

test("a query that timed out stops looking up its paths", async () => {
  process.env.AGENT_FS_SQL_TIMEOUT_MS = "1";
  const { ctx } = await createTestContext();
  const query = Array.from({ length: 5_000 }, (_, i) => `SELECT * FROM '/${i}.csv'`).join(" UNION ALL ");
  const select = spyOn(ctx.db, "select");
  await expect(sql(ctx, { query })).rejects.toThrow("Query timed out after 1ms");
  await Bun.sleep(20);
  const lookups = select.mock.calls.length;
  await Bun.sleep(20);
  expect(select.mock.calls.length).toBe(lookups);
  expect(lookups).toBeLessThan(5_000);
  select.mockRestore();
});

describe("sql op total input size", () => {
  test("bound documents over the total byte limit are refused", async () => {
    const { ctx } = await createTestContext();
    const content = `id,v\n${"1,abcdefgh\n".repeat(10)}`;
    for (const name of ["a", "b", "c"]) {
      await write(ctx, { path: `/lake/${name}.csv`, content });
    }
    process.env.AGENT_FS_SQL_MAX_TOTAL_BYTES = String(content.length * 2);
    // Each file is under the limit; the glob's total is not.
    await expect(sql(ctx, { query: "SELECT count(*) FROM '/lake/*.csv'" })).rejects.toThrow(
      /in total, limit/
    );
    // Separate bindings count toward the same total.
    await expect(
      sql(ctx, {
        query: "SELECT 1",
        tables: { a: "/lake/a.csv", b: "/lake/b.csv", c: "/lake/c.csv" },
      })).rejects.toThrow(/in total, limit/);
    const ok = await sql(ctx, {
      query: "SELECT count(*) AS n FROM a, b",
      tables: { a: "/lake/a.csv", b: "/lake/b.csv" },
    });
    expect(ok.rows).toEqual([{ n: 100 }]);
  });
});

// Each query runs in its own process, so the memory it reports is its own. Only Linux reports the peak.
describe.skipIf(process.platform !== "linux")("sql op result memory", () => {
  const measure = async (query: string, maxRows: number, memoryLimit: string) => {
    const child = Bun.spawn(
      ["bun", join(import.meta.dir, "fixtures", "sql-result-memory-child.ts"), query, String(maxRows)],
      { env: { ...process.env, AGENT_FS_SQL_MEMORY_LIMIT: memoryLimit }, stdout: "pipe", stderr: "pipe" }
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    return JSON.parse(stdout) as {
      rowCount?: number;
      truncated?: boolean;
      error?: string;
      peakMiB: number;
      keptMiB: number;
    };
  };

  // 300 MB of rows, of which the 16 MB result limit returns 559.
  const wide = "SELECT repeat('x', 30000) AS v FROM range(10001)";
  test.each([
    ["narrow rows", "SELECT repeat('x', 100) AS v FROM range(10001)", 10_000, true],
    ["rows inside the result limit", "SELECT repeat('x', 30000) AS v FROM range(500)", 500, false],
    ["rows past the result limit", wide, 559, true],
    ["rows of an earlier statement", `${wide}; SELECT 1 AS v`, 1, false],
  ])("%s take a bounded amount of memory", async (_, query, rowCount, truncated) => {
    const res = await measure(query, 10_000, "64MB");
    expect(res).toMatchObject({ rowCount, truncated });
    // The DuckDB limit, the result limit, and 128 MB for the JavaScript heap and the allocators.
    expect(res.peakMiB).toBeLessThanOrEqual(64 + 16 + 128);
  }, 30_000);

  test("the tables of a query are freed when it returns before its last row", async () => {
    const table = "CREATE TABLE t AS SELECT random() AS a, random() AS b, random() AS c, random() AS d FROM range(5000000)";
    const res = await measure(`${table}; SELECT * FROM t`, 10, "512MB");
    expect(res).toMatchObject({ rowCount: 10, truncated: true });
    expect(res.peakMiB).toBeGreaterThan(150);
    expect(res.keptMiB).toBeLessThan(100);
  }, 30_000);

  test("the tables of a query are freed after an unread earlier SELECT, whether the final statement returns or throws", async () => {
    const prefix =
      "CREATE TABLE t AS SELECT random() AS a, random() AS b, random() AS c, random() AS d FROM range(5000000); SELECT * FROM t LIMIT 10";
    const ok = await measure(`${prefix}; SELECT 1 AS ok`, 10, "512MB");
    expect(ok).toMatchObject({ rowCount: 1, truncated: false });
    expect(ok.peakMiB).toBeGreaterThan(150);
    expect(ok.keptMiB).toBeLessThan(100);

    const err = await measure(`${prefix}; SELECT * FROM no_such_table`, 10, "512MB");
    expect(err.error).toMatch(/no_such_table/);
    expect(err.peakMiB).toBeGreaterThan(150);
    expect(err.keptMiB).toBeLessThan(100);
  }, 30_000);
});

test("closing an earlier streaming SELECT does not abort an open transaction", async () => {
  const { ctx } = await createTestContext();
  const res = await sql(ctx, {
    query: "BEGIN; CREATE TABLE t AS SELECT 1 AS a; SELECT * FROM t; INSERT INTO t VALUES (2); COMMIT; SELECT count(*) AS n FROM t",
  });
  expect(res.rows).toEqual([{ n: 2 }]);
});

describe("sql op memory limit", () => {
  test("loads and queries over the limit fail cleanly and the process lives on", async () => {
    // A child process, because the failure this guards against aborts the whole process.
    const cwd = mkdtempSync(join(tmpdir(), "agent-fs-sql-memory-"));
    try {
      const child = Bun.spawn(["bun", join(import.meta.dir, "fixtures", "sql-memory-child.ts")], {
        cwd,
        env: { ...process.env, AGENT_FS_SQL_MEMORY_LIMIT: "32MB" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      const [load, query, small] = stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(load.error).toBe("VALIDATION_ERROR");
      expect(load.message).toMatch(/^Failed to load \/big\.parquet as parquet: Out of Memory Error: .+$/);
      expect(load.suggestion).toContain("AGENT_FS_SQL_MEMORY_LIMIT");
      expect(query.error).toBe("VALIDATION_ERROR");
      expect(query.message).toMatch(/^Out of Memory Error: .+$/);
      expect(query.suggestion).toContain("AGENT_FS_SQL_MEMORY_LIMIT");
      expect(small).toEqual([{ n: 1 }]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("a SQLite load over the limit fails cleanly and writes no spill files", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agent-fs-sql-sqlite-memory-"));
    const created = new Set<string | null>();
    const watcher = watch(cwd, (_, name) => created.add(name));
    try {
      const child = Bun.spawn(["bun", join(import.meta.dir, "fixtures", "sql-sqlite-memory-child.ts")], {
        cwd,
        // DuckDB takes 80% of SLURM_MEM_PER_NODE as its default limit, so this stands in for a small server.
        env: { ...process.env, AGENT_FS_SQL_MEMORY_LIMIT: "32MB", SLURM_MEM_PER_NODE: "64M" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      const [defaults, small, wide] = stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(defaults).toEqual({ memory: "48.8 MiB" });
      expect(small).toEqual([{ n: 10 }]);
      expect(created).not.toContain(".tmp");
      expect(wide.error).toBe("VALIDATION_ERROR");
      expect(wide.message).toMatch(/^Failed to load \/wide\.db as sqlite: Out of Memory Error: .+\/30\.5 MiB used\)$/);
      expect(wide.suggestion).toContain("AGENT_FS_SQL_MEMORY_LIMIT");
    } finally {
      watcher.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
