import { describe, expect, spyOn, test } from "bun:test";
import { commentCommands } from "../commands/comment.js";
import type { ApiClient } from "../api-client.js";

describe("comment commands", () => {
  test("includes the resolved drive in notification operations", async () => {
    const calls: Array<{
      orgId: string;
      op: string;
      params: Record<string, unknown>;
    }> = [];
    const client = {
      callOp: async (
        orgId: string,
        op: string,
        params: Record<string, unknown>
      ) => {
        calls.push({ orgId, op, params });
        return { notifications: [], unreadCount: 0 };
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;

    const command = commentCommands(
      client,
      () => "org-1",
      (orgId) => {
        expect(orgId).toBe("org-1");
        return "drive-2";
      }
    );

    await command.parseAsync(["notifications", "--unread"], { from: "user" });

    expect(calls).toEqual([
      {
        orgId: "org-1",
        op: "comment-notification-list",
        params: { unreadOnly: true, driveId: "drive-2" },
      },
    ]);
  });

  test("maps --prefix to pathPrefix", async () => {
    const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      callOp: async (_orgId: string, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return { comments: [] };
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;

    const command = commentCommands(client, () => "org-1", () => "drive-2");
    await command.parseAsync(["list", "--prefix", "docs/"], { from: "user" });

    expect(calls).toEqual([
      {
        op: "comment-list",
        params: { pathPrefix: "docs/", driveId: "drive-2" },
      },
    ]);
  });

  test("maps repeatable mention flags for add, reply, and update", async () => {
    const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      callOp: async (_orgId: string, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return {};
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    const command = commentCommands(client, () => "org-1", () => "drive-2");

    await command.parseAsync([
      "add",
      "/doc.md",
      "--body",
      "Review",
      "--mention",
      "user-1",
      "--mention",
      "person@example.com",
    ], { from: "user" });
    await command.parseAsync([
      "reply",
      "comment-1",
      "--body",
      "Reply",
      "--mention",
      "user-2",
    ], { from: "user" });
    await command.parseAsync([
      "update",
      "comment-2",
      "--body",
      "Updated",
      "--mention",
      "user-3",
    ], { from: "user" });

    expect(calls).toEqual([
      {
        op: "comment-add",
        params: {
          path: "/doc.md",
          body: "Review",
          mentions: ["user-1", "person@example.com"],
          driveId: "drive-2",
        },
      },
      {
        op: "comment-add",
        params: {
          parentId: "comment-1",
          body: "Reply",
          mentions: ["user-2"],
          driveId: "drive-2",
        },
      },
      {
        op: "comment-update",
        params: {
          id: "comment-2",
          body: "Updated",
          mentions: ["user-3"],
          driveId: "drive-2",
        },
      },
    ]);
  });

  test("omits mention parameters unless flags are present", async () => {
    const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      callOp: async (_orgId: string, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return {};
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    const command = commentCommands(client, () => "org-1", () => "drive-2");

    await command.parseAsync(["add", "/doc.md", "--body", "No mention"], { from: "user" });
    await command.parseAsync(["update", "comment-1", "--body", "Keep mentions"], { from: "user" });

    expect(calls).toEqual([
      {
        op: "comment-add",
        params: { path: "/doc.md", body: "No mention", driveId: "drive-2" },
      },
      {
        op: "comment-update",
        params: { id: "comment-1", body: "Keep mentions", driveId: "drive-2" },
      },
    ]);
  });

  test("maps repeatable notification kinds", async () => {
    const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      callOp: async (_orgId: string, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return { notifications: [], unreadCount: 0 };
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    const command = commentCommands(client, () => "org-1", () => "drive-2");

    await command.parseAsync([
      "notifications",
      "--kind",
      "comment",
      "--kind",
      "mention",
    ], { from: "user" });

    expect(calls).toEqual([
      {
        op: "comment-notification-list",
        params: { kinds: ["comment", "mention"], driveId: "drive-2" },
      },
    ]);
  });

  test("maps clear mentions and read-all kinds", async () => {
    const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      callOp: async (_orgId: string, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return {};
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    const command = commentCommands(client, () => "org-1", () => "drive-2");

    await command.parseAsync([
      "update",
      "comment-1",
      "--body",
      "Clear mentions",
      "--clear-mentions",
    ], { from: "user" });
    await command.parseAsync([
      "read",
      "--all",
      "--kind",
      "mention",
    ], { from: "user" });

    expect(calls).toEqual([
      {
        op: "comment-update",
        params: { id: "comment-1", body: "Clear mentions", mentions: [], driveId: "drive-2" },
      },
      {
        op: "comment-notification-read",
        params: { all: true, kinds: ["mention"], driveId: "drive-2" },
      },
    ]);
  });

  /**
   * `comment list --limit` went through a bare `parseInt`, so "abc" reached the
   * server as `null` (a schema error that never names the flag) and "2x" was
   * silently read as 2. Both must now fail in the CLI before any request.
   */
  test("comment list rejects a non-integer --limit before sending a request", async () => {
    const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      callOp: async (_orgId: string, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return { comments: [] };
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    const command = commentCommands(client, () => "org-1", () => "drive-2");

    const error = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    try {
      await expect(
        command.parseAsync(["list", "--prefix", "/", "--limit", "2x"], { from: "user" })
      ).rejects.toThrow(/exit 1|expects an integer/);
      expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toContain(
        'Error: --limit expects an integer, got "2x"'
      );
      expect(calls).toEqual([]);
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  test("rejects supplied empty numeric flags before sending a request", async () => {
    const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      callOp: async (_orgId: string, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return {};
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    const command = commentCommands(client, () => "org-1", () => "drive-2");

    const error = spyOn(console, "error").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    try {
      await expect(
        command.parseAsync(["add", "/doc.md", "--body", "hi", "--line", ""], { from: "user" })
      ).rejects.toThrow(/exit 1|expects an integer/);
      await expect(
        command.parseAsync(["list", "--limit="], { from: "user" })
      ).rejects.toThrow(/exit 1|expects an integer/);
      expect(calls).toEqual([]);
      const stderr = error.mock.calls.map((c) => String(c[0])).join("\n");
      expect(stderr).toContain('--line expects an integer, got ""');
      expect(stderr).toContain('--limit expects an integer, got ""');
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  test("comment list still parses a valid --limit", async () => {
    const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
    const client = {
      callOp: async (_orgId: string, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return { comments: [] };
      },
    } as Pick<ApiClient, "callOp"> as ApiClient;
    const command = commentCommands(client, () => "org-1", () => "drive-2");

    await command.parseAsync(["list", "--prefix", "/", "--limit", "25"], { from: "user" });

    expect(calls).toEqual([
      { op: "comment-list", params: { pathPrefix: "/", limit: 25, driveId: "drive-2" } },
    ]);
  });
});
