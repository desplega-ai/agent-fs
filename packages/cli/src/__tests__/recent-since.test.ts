import { describe, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { registerOpCommands } from "../commands/ops.js";
import { getOpDefinition } from "@/core";
import type { ApiClient } from "../api-client.js";

function makeRoot(onCall: (params: Record<string, unknown>) => void) {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    callOp: async (_orgId: string, _op: string, params: Record<string, unknown>) => {
      calls.push(params);
      onCall(params);
      return { entries: [] };
    },
  } as Pick<ApiClient, "callOp"> as ApiClient;
  let orgLookups = 0;
  let preActions = 0;
  const program = new Command("agent-fs").option("--org <id>");
  program.hook("preAction", async () => {
    preActions += 1;
  });
  registerOpCommands(program, client, () => {
    orgLookups += 1;
    return "org-1";
  });
  return {
    program,
    calls,
    counts: () => ({ orgLookups, preActions }),
  };
}

function spyExit() {
  const error = spyOn(console, "error").mockImplementation(() => {});
  const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as typeof process.exit);
  return {
    error,
    restore: () => {
      exit.mockRestore();
      error.mockRestore();
    },
  };
}

describe("recent --since wire values", () => {
  test("sends an epoch as a number, not a string", async () => {
    const { program, calls } = makeRoot(() => {});
    await program.parseAsync(["--org", "team", "recent", "/", "--since", "1700000000000"], {
      from: "user",
    });
    expect(calls[0].since).toBe(1700000000000);
    expect(typeof calls[0].since).toBe("number");
  });

  test("keeps a four-digit year as a date, so the server cutoff is that January 1", async () => {
    const { program, calls } = makeRoot(() => {});
    await program.parseAsync(["--org", "team", "recent", "/", "--since", "2026"], {
      from: "user",
    });
    expect(calls[0].since).toBe("2026");
    const parsed = getOpDefinition("recent")!.schema.parse(calls[0]) as { since: Date };
    expect(parsed.since.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });

  test("trims a space-padded ISO timestamp before sending it", async () => {
    const { program, calls } = makeRoot(() => {});
    await program.parseAsync(
      ["--org", "team", "recent", "/", "--since", " 2026-06-10T18:19:06.068Z "],
      { from: "user" }
    );
    expect(calls[0].since).toBe("2026-06-10T18:19:06.068Z");
  });

  test("rejects an out-of-range epoch before preAction and sends nothing", async () => {
    const { program, calls, counts } = makeRoot(() => {});
    const spies = spyExit();
    try {
      await expect(
        program.parseAsync(
          ["--org", "team", "recent", "/", "--since", "99999999999999999"],
          { from: "user" }
        )
      ).rejects.toThrow(/exit 1|must be a duration/);
      expect(calls).toEqual([]);
      expect(counts()).toEqual({ orgLookups: 0, preActions: 0 });
    } finally {
      spies.restore();
    }
  });

  test("rejects a malformed value and prints one line before preAction", async () => {
    const { program, calls, counts } = makeRoot(() => {});
    const spies = spyExit();
    try {
      await expect(
        program.parseAsync(
          ["--org", "team", "recent", "/", "--since", "two\nlines"],
          { from: "user" }
        )
      ).rejects.toThrow(/exit 1|must be a duration/);
      expect(calls).toEqual([]);
      expect(counts()).toEqual({ orgLookups: 0, preActions: 0 });
      const stderr = spies.error.mock.calls.map((c) => String(c[0])).join("\n");
      expect(stderr.split("\n")).toHaveLength(1);
    } finally {
      spies.restore();
    }
  });
});
