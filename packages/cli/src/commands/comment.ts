import { Command } from "commander";
import type { ApiClient } from "../api-client.js";
import { parseNumericFlagOrExit } from "./ops.js";
import { collect } from "./collect.js";

export function commentCommands(
  client: ApiClient,
  getOrgId: () => string | Promise<string>,
  getDriveId: (orgId?: string) => string | Promise<string>
) {
  const cmd = new Command("comment").description("Document comments");

  async function callOp(opName: string, params: Record<string, any>) {
    try {
      const orgId = await getOrgId();
      const driveId = await getDriveId(orgId);
      return await client.callOp(orgId, opName, { ...params, driveId });
    } catch (err: any) {
      if (err?.cause?.code === "ECONNREFUSED" || err?.message?.includes("fetch failed")) {
        console.error(
          "Cannot connect to agent-fs daemon.\n" +
          "Start with: agent-fs daemon start\n" +
          "Or set AGENT_FS_API_URL to connect to a remote server."
        );
        process.exit(1);
      }
      throw err;
    }
  }

  cmd
    .command("add")
    .argument("<path>", "File path to comment on")
    .requiredOption("--body <text>", "Comment body")
    .option("--line <n>", "Line number (sets both line-start and line-end)")
    .option("--line-start <n>", "Start line")
    .option("--line-end <n>", "End line")
    .option("--quoted-content <text>", "Quoted content from the file")
    .option("--quote <text>", "Exact text the comment anchors to (re-found after edits)")
    .option("--quote-prefix <text>", "Text just before --quote, to pick the right occurrence")
    .option("--quote-suffix <text>", "Text just after --quote, to pick the right occurrence")
    .option(
      "--mention <user-id-or-email>",
      "Mention a drive member (repeatable)",
      collect,
      [] as string[]
    )
    .description("Add a comment to a file")
    .action(async (path: string, opts: any) => {
      try {
        const params: Record<string, any> = { path, body: opts.body };
        if (opts.quotedContent) params.quotedContent = opts.quotedContent;
        if (opts.quote) {
          params.quote = { exact: opts.quote, prefix: opts.quotePrefix, suffix: opts.quoteSuffix };
        }
        if (opts.line) {
          const line = parseNumericFlagOrExit(opts.line, "line");
          params.lineStart = line;
          params.lineEnd = line;
        }
        if (opts.lineStart) params.lineStart = parseNumericFlagOrExit(opts.lineStart, "line-start");
        if (opts.lineEnd) params.lineEnd = parseNumericFlagOrExit(opts.lineEnd, "line-end");
        if (opts.mention.length > 0) params.mentions = opts.mention;
        const result = await callOp("comment-add", params);
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("reply")
    .argument("<comment-id>", "Parent comment ID to reply to")
    .requiredOption("--body <text>", "Reply body")
    .option(
      "--mention <user-id-or-email>",
      "Mention a drive member (repeatable)",
      collect,
      [] as string[]
    )
    .description("Reply to a comment")
    .action(async (commentId: string, opts: any) => {
      try {
        const params: Record<string, any> = {
          parentId: commentId,
          body: opts.body,
        };
        if (opts.mention.length > 0) params.mentions = opts.mention;
        const result = await callOp("comment-add", params);
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("list")
    .argument("[path]", "File path to list comments for")
    .option("--prefix <path>", "Directory path prefix to list comments below")
    .option("--resolved", "Show resolved comments")
    .option("--limit <n>", "Max results")
    .option("--offset <n>", "Skip N results")
    .description("List comments")
    .action(async (path: string | undefined, opts: any) => {
      try {
        if (path && opts.prefix !== undefined) {
          throw new Error("Use either <path> or --prefix, not both");
        }
        const params: Record<string, any> = {};
        if (path) params.path = path;
        if (opts.prefix !== undefined) params.pathPrefix = opts.prefix;
        if (opts.resolved) params.resolved = true;
        if (opts.limit) params.limit = parseNumericFlagOrExit(opts.limit, "limit");
        if (opts.offset) params.offset = parseNumericFlagOrExit(opts.offset, "offset");
        const result = await callOp("comment-list", params);
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("get")
    .argument("<id>", "Comment ID")
    .description("Get a comment with its replies")
    .action(async (id: string) => {
      try {
        const result = await callOp("comment-get", { id });
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("update")
    .argument("<id>", "Comment ID")
    .requiredOption("--body <text>", "New comment body")
    .option(
      "--mention <user-id-or-email>",
      "Replace mentions with drive members (repeatable)",
      collect,
      [] as string[]
    )
    .option("--clear-mentions", "Remove every mention")
    .description("Update a comment")
    .action(async (id: string, opts: any) => {
      try {
        const params: Record<string, any> = { id, body: opts.body };
        if (opts.clearMentions && opts.mention.length > 0) {
          throw new Error("Use --clear-mentions or --mention, not both");
        }
        if (opts.clearMentions) params.mentions = [];
        else if (opts.mention.length > 0) params.mentions = opts.mention;
        const result = await callOp("comment-update", params);
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("delete")
    .argument("<id>", "Comment ID")
    .description("Delete a comment (soft delete)")
    .action(async (id: string) => {
      try {
        const result = await callOp("comment-delete", { id });
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("resolve")
    .argument("<id>", "Comment ID")
    .description("Resolve a comment")
    .action(async (id: string) => {
      try {
        const result = await callOp("comment-resolve", { id, resolved: true });
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("reopen")
    .argument("<id>", "Comment ID")
    .description("Reopen a resolved comment")
    .action(async (id: string) => {
      try {
        const result = await callOp("comment-resolve", { id, resolved: false });
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("notifications")
    .option("--unread", "Show unread notifications only")
    .option(
      "--kind <comment|mention>",
      "Notification kind (repeatable; default: comment)",
      collect,
      [] as string[]
    )
    .option("--limit <n>", "Max results (1-100)")
    .description("List comment notifications for the current user")
    .action(async (opts: any) => {
      try {
        const params: Record<string, any> = {};
        if (opts.unread) params.unreadOnly = true;
        if (opts.kind.length > 0) params.kinds = opts.kind;
        if (opts.limit !== undefined) {
          const limit = Number(opts.limit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            throw new Error("--limit must be an integer between 1 and 100");
          }
          params.limit = limit;
        }
        const result = await callOp("comment-notification-list", params);
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  cmd
    .command("read")
    .argument("[ids...]", "Notification event IDs")
    .option("--all", "Mark all notifications in the active drive as read")
    .option(
      "--kind <comment|mention>",
      "Notification kind for --all (repeatable; default: comment)",
      collect,
      [] as string[]
    )
    .description("Mark comment notifications as read")
    .action(async (ids: string[] | undefined, opts: any) => {
      try {
        const notificationIds = ids ?? [];
        if (opts.all && notificationIds.length > 0) {
          throw new Error("Provide notification IDs or --all, not both");
        }
        if (!opts.all && notificationIds.length === 0) {
          throw new Error("Provide one or more notification IDs or --all");
        }
        if (!opts.all && opts.kind.length > 0) {
          throw new Error("Use --kind only with --all");
        }
        if (notificationIds.length > 100) {
          throw new Error("At most 100 notification IDs can be marked read at once");
        }

        const params = opts.all
          ? { all: true, ...(opts.kind.length > 0 ? { kinds: opts.kind } : {}) }
          : { ids: notificationIds };
        const result = await callOp("comment-notification-read", params);
        console.log(JSON.stringify(result, null, 2));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  return cmd;
}
