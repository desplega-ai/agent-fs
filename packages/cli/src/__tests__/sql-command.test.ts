import { describe, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { parseTableBinding, sqlCommand } from "../commands/sql.js";
import type { ApiClient } from "../api-client.js";

describe("parseTableBinding", () => {
  test("plain name=path", () => {
    expect(parseTableBinding("sales=/data/sales.csv")).toEqual({
      name: "sales",
      value: "/data/sales.csv",
    });
  });

  test("format override via :format suffix", () => {
    expect(parseTableBinding("logs=/raw/data.txt:csv")).toEqual({
      name: "logs",
      value: { path: "/raw/data.txt", format: "csv" },
    });
    expect(parseTableBinding("app=/backups/dump:sqlite")).toEqual({
      name: "app",
      value: { path: "/backups/dump", format: "sqlite" },
    });
  });

  test("unknown suffix after colon is kept as part of the path", () => {
    expect(parseTableBinding("t=/odd/file:v2.csv")).toEqual({
      name: "t",
      value: "/odd/file:v2.csv",
    });
  });

  test("path may contain = after the first one", () => {
    expect(parseTableBinding("t=/a/b=c.csv")).toEqual({
      name: "t",
      value: "/a/b=c.csv",
    });
  });

  test("rejects bindings without a name", () => {
    expect(() => parseTableBinding("/data/sales.csv")).toThrow(/Invalid --table/);
    expect(() => parseTableBinding("=x.csv")).toThrow(/Invalid --table/);
  });
});

/**
 * `sql --max-rows` went through a bare `parseInt`, so "abc" reached the server
 * as `null` (a schema error that never names the flag) and "2x" was silently
 * read as 2. Both must now fail in the CLI before any request.
 */
describe("sql --max-rows", () => {
  function makeSqlCommand(onCall: (params: Record<string, unknown>) => void) {
    const client = {
      callOp: async (_orgId: string, _op: string, params: Record<string, unknown>) => {
        onCall(params);
        return { rows: [], columns: [] };
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    const program = new Command("agent-fs");
    return sqlCommand(program, client, () => "org-1");
  }

  test("rejects a non-integer --max-rows before sending a request", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const cmd = makeSqlCommand((params) => calls.push(params));

    const error = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    try {
      await expect(
        cmd.parseAsync(["SELECT 1", "--max-rows", "abc"], { from: "user" })
      ).rejects.toThrow(/exit 1|expects an integer/);
      expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toContain(
        'Error: --max-rows expects an integer, got "abc"'
      );
      expect(calls).toEqual([]);
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  test("rejects trailing garbage that bare parseInt silently truncated", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const cmd = makeSqlCommand((params) => calls.push(params));

    const error = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    try {
      await expect(
        cmd.parseAsync(["SELECT 1", "--max-rows", "2x"], { from: "user" })
      ).rejects.toThrow(/exit 1|expects an integer/);
      expect(calls).toEqual([]);
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  test("rejects a bad --max-rows during parsing, before root preAction", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = {
      callOp: async (_orgId: string, _op: string, params: Record<string, unknown>) => {
        calls.push(params);
        return { rows: [], columns: [] };
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    let orgLookups = 0;
    let preActions = 0;
    const root = new Command("agent-fs").option("--org <id>");
    root.hook("preAction", async () => {
      preActions += 1;
    });
    root.addCommand(
      sqlCommand(root, client, () => {
        orgLookups += 1;
        return "org-1";
      })
    );

    const error = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    try {
      await expect(
        root.parseAsync(["--org", "team", "sql", "SELECT 1", "--max-rows", "abc"], { from: "user" })
      ).rejects.toThrow(/exit 1|expects an integer/);
      expect(orgLookups).toBe(0);
      expect(preActions).toBe(0);
      expect(calls).toEqual([]);
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  test("still sends a valid --max-rows as a number", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const cmd = makeSqlCommand((params) => calls.push(params));

    await cmd.parseAsync(["SELECT 1", "--max-rows", "10"], { from: "user" });

    expect(calls[0]).toMatchObject({ query: "SELECT 1", maxRows: 10 });
    expect(typeof calls[0].maxRows).toBe("number");
  });
});
