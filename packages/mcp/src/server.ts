import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { objectFromShape, type AnyObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerRequest, ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import {
  getProfile,
  updateProfile,
  profileUpdateSchema,
  resolveContext,
  dispatchOp,
  listUserOrgs,
  listDrivesForUser,
  getUserDriveRole,
  getUserByEmail,
  listOrgMembers,
  listDriveMembers,
  inviteToOrg,
  inviteAcceptUrl,
  listInvites,
  revokeInvite,
  acceptInvite,
  parseInviteToken,
  addDriveMember,
  updateOrgMemberRole,
  removeOrgMember,
  updateDriveMemberRole,
  removeDriveMember,
  requireOrgRole,
  requireDriveAdmin,
  assertDriveInOrg,
  VERSION,
} from "@/core";
import type { OpContext, DB, DriveGrant, EmbeddingProvider, StorageAdapter } from "@/core";
import { registerTools } from "./tools.js";

export type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** Where tools are registered: the part of `McpServer` that `registerTools` and `registerIdentityTools` use. */
export interface ToolRegistry {
  tool<Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: Shape,
    handler: (params: z.infer<z.ZodObject<Shape>>, extra: Extra) => Promise<CallToolResult>
  ): void;
}

export interface McpServerOptions {
  db: DB;
  s3: StorageAdapter;
  embeddingProvider: EmbeddingProvider | null;
  appUrl?: string;
  apiUrlSource?: "configured" | "request";
}

// Only elicitation uses it, which no tool does. By default every McpServer builds its own Ajv.
const jsonSchemaValidator = new AjvJsonSchemaValidator();

/**
 * Builds the tool table once and returns a function that makes a server for one
 * request from it. The SDK allows one transport per server, so requests cannot
 * share a server, but they can share the tools: those hold no request state.
 * What a request brings (user, public API address, source) reaches the handlers through
 * `extra.authInfo.extra`.
 */
export function createMcpServerFactory(options: McpServerOptions): () => McpServer {
  const { db, s3, embeddingProvider, appUrl, apiUrlSource } = options;

  const tools: Array<{ name: string; config: { description: string; inputSchema: AnyObjectSchema }; handler: any }> = [];
  const server: ToolRegistry = {
    tool: (name, description, shape, handler) => {
      tools.push({ name, config: { description, inputSchema: objectFromShape(shape) }, handler });
    },
  };

  const getContext = async (extra: Extra): Promise<OpContext> => {
    const authInfo = extra.authInfo;
    if (!authInfo?.extra?.user) {
      throw new Error("No auth context — MCP must be accessed through the HTTP server");
    }
    const user = authInfo.extra.user as { id: string; email: string };
    /** Public address of the API server, for absolute /share links. */
    const apiUrl = authInfo.extra.apiUrl as string | undefined;
    const source = authInfo.extra.source as string | undefined;
    const resolved = await resolveContext(db, { userId: user.id });
    return { db, s3, orgId: resolved.orgId, driveId: resolved.driveId, userId: user.id, embeddingProvider, appUrl, apiUrl, apiUrlSource, source };
  };

  registerTools(server, getContext);

  // health tool — lets agents check system readiness
  server.tool("health", "Check agent-fs system health: database, S3, embeddings, version.", {}, async (_params, extra) => {
    const status: Record<string, unknown> = { version: VERSION };

    // Database — verify by listing root (touches DB + validates context)
    try {
      const ctx = await getContext(extra);
      const result = await dispatchOp(ctx, "ls", { path: "/" }, { skipAuth: true }) as any;
      status.database = { ok: true, rootEntries: result.entries?.length ?? 0 };
    } catch (err) {
      // Never echo internal errors (paths, SQL, endpoints) to the caller.
      console.error("mcp health: database check failed:", err);
      status.database = { ok: false };
    }

    // S3
    try {
      await s3.listObjects("", { delimiter: "/" });
      status.s3 = { ok: true };
    } catch (err) {
      console.error("mcp health: s3 check failed:", err);
      status.s3 = { ok: false };
    }

    // Embeddings
    status.embeddings = {
      configured: !!embeddingProvider,
    };

    return {
      content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
    };
  });

  registerIdentityTools(server, { db, getContext });

  return () => {
    const mcpServer = new McpServer({ name: "agent-fs", version: VERSION }, { jsonSchemaValidator });
    for (const { name, config, handler } of tools) mcpServer.registerTool(name, config, handler);
    return mcpServer;
  };
}

/**
 * Register identity-related tools (whoami + member management).
 *
 * Exported separately from `createMcpServerFactory` so tests can register the tools
 * on a mock server and invoke the captured handlers with synthetic auth
 * contexts (same pattern as `registerTools`).
 *
 * RBAC policy (mirrors HTTP member management):
 * - Org member list/invite/update/remove require org 'admin'.
 * - Drive member list/update/remove require drive 'admin' or org 'admin',
 *   and the drive must belong to the caller's active org.
 */
export function registerIdentityTools(
  server: ToolRegistry,
  deps: { db: DB; getContext: (extra: Extra) => Promise<OpContext> }
) {
  const { db, getContext } = deps;

  /**
   * Authorize a member-management call. Drive-scoped requests are bound to
   * the active org first (NotFound for unknown AND cross-org drives, so
   * other tenants' drive IDs are unprobeable), then require drive admin or
   * org admin. Org-scoped requests require org admin.
   */
  const requireMemberAdmin = async (ctx: OpContext, driveId?: string) => {
    if (driveId) {
      await assertDriveInOrg(db, { driveId, orgId: ctx.orgId });
      await requireDriveAdmin(db, { userId: ctx.userId, driveId });
    } else {
      await requireOrgRole(db, { userId: ctx.userId, orgId: ctx.orgId, requiredRole: "admin" });
    }
  };

  // whoami tool — lets agents check their identity and permissions
  server.tool("whoami", "Get current user identity, org memberships, and drive roles.", {}, async (_params, extra) => {
    const ctx = await getContext(extra);
    const userId = ctx.userId;

    const orgs = await listUserOrgs(db, userId);
    const orgDetails = await Promise.all(orgs.map(async (org) => {
      // Strict membership: only drives the user is an explicit member of.
      const drives = await listDrivesForUser(db, org.id, userId);
      return {
        orgId: org.id,
        orgName: org.name,
        drives: await Promise.all(drives.map(async (d) => ({
          driveId: d.id,
          driveName: d.name,
          role: await getUserDriveRole(db, userId, d.id),
        }))),
      };
    }));

    const email = (extra.authInfo?.extra?.user as any)?.email;

    const result = {
      userId,
      ...(email ? { email } : {}),
      activeOrg: ctx.orgId,
      activeDrive: ctx.driveId,
      memberships: orgDetails,
    };

    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    };
  });

  server.tool("profile-get", "Get your own profile.", {}, async (_params, extra) => {
    const result = await getProfile(db, (await getContext(extra)).userId);
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
  });
  server.tool("profile-set", "Update your own display name (null clears it).", profileUpdateSchema.shape, async (params, extra) => {
    try {
      const result = await updateProfile(db, (await getContext(extra)).userId, params);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: (err as Error).message }) }] };
    }
  });

  // --- Member management tools ---

  server.tool(
    "member-list",
    "List members of the current org (requires org admin), or a specific drive in the current org (requires drive admin or org admin) if driveId is provided.",
    { driveId: z.string().optional().describe("Drive ID to list members for. Omit for org members.") },
    async (params: { driveId?: string }, extra) => {
      const ctx = await getContext(extra);
      try {
        await requireMemberAdmin(ctx, params.driveId);
        const members = params.driveId
          ? await listDriveMembers(db, params.driveId)
          : await listOrgMembers(db, ctx.orgId);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ members }, null, 2) }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "member-invite",
    "Invite a user to the current org by email (requires org admin). Someone not yet in the org, with or without an account, gets a pending invite (status 'pending') with an acceptUrl (or token) valid 7 days: give it to the person, who signs in as (or registers) that email and accepts it; they join only then, and this tool sends nothing. Someone already in the org has the grants applied at once (status 'added'); grants only raise, so the returned role and drives are what they hold afterwards, never lower than before (use member-update-role to lower one). Pass drives to grant exactly those drives, each with its own role; omit drives to grant only the org's default drive with the org role; pass [] for org membership without drive access.",
    {
      email: z.string().describe("Email of the user to invite"),
      role: z.enum(["viewer", "editor", "admin"]).describe("Org role to assign"),
      drives: z
        .array(
          z.object({
            driveId: z.string().describe("Drive ID in the current org"),
            role: z.enum(["viewer", "editor", "admin"]).describe("Role on this drive"),
          })
        )
        .optional()
        .describe("Drives to grant. Omit for the default drive only."),
    },
    async (
      params: { email: string; role: "viewer" | "editor" | "admin"; drives?: DriveGrant[] },
      extra
    ) => {
      const ctx = await getContext(extra);
      try {
        await requireMemberAdmin(ctx);
        const result = await inviteToOrg(db, {
          orgId: ctx.orgId,
          email: params.email,
          role: params.role,
          drives: params.drives,
          invitedBy: ctx.userId,
        });
        const body =
          result.status === "pending"
            ? {
                ok: true,
                status: result.status,
                invited: result.email,
                role: params.role,
                drives: result.drives,
                inviteId: result.inviteId,
                token: result.token,
                acceptUrl: inviteAcceptUrl(ctx.appUrl, result.token),
                expiresAt: result.expiresAt,
              }
            : { ok: true, status: result.status, invited: result.email, role: result.orgRole, drives: result.drives };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "member-invites",
    "List pending invites of the current org, or revoke one by passing revokeId (requires org admin). Expired invites are listed with expired: true.",
    { revokeId: z.string().optional().describe("Pending invite id to revoke. Omit to list.") },
    async (params: { revokeId?: string }, extra) => {
      const ctx = await getContext(extra);
      try {
        await requireMemberAdmin(ctx);
        if (params.revokeId) await revokeInvite(db, { orgId: ctx.orgId, inviteId: params.revokeId });
        const body = params.revokeId
          ? { ok: true, revoked: params.revokeId }
          : { invites: await listInvites(db, ctx.orgId) };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "invite-accept",
    "Accept an org invite as the current account. Pass the accept link or its token. The account's email must be the invited email.",
    { token: z.string().describe("Accept link (https://.../invite#<token>) or the bare token") },
    async (params: { token: string }, extra) => {
      const ctx = await getContext(extra);
      try {
        const token = parseInviteToken(params.token);
        if (!token) throw new Error("Not an invite link or token");
        const result = await acceptInvite(db, { token, userId: ctx.userId });
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...result }, null, 2) }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "member-add",
    "Add an existing member of the current org to a drive in the current org, (requires drive admin or org admin). Grants only raise: a role they already hold on the drive is never lowered, and the result carries the role they end up with. To lower a role, use member-update-role. To bring in someone outside the org, use member-invite.",
    {
      email: z.string().describe("Email of an existing org member"),
      driveId: z.string().describe("Drive ID in the current org"),
      role: z.enum(["viewer", "editor", "admin"]).describe("Role on the drive"),
    },
    async (params: { email: string; driveId: string; role: "viewer" | "editor" | "admin" }, extra) => {
      const ctx = await getContext(extra);
      try {
        // Authorize before the email lookup so non-admins can't probe
        // whether an account exists.
        await requireMemberAdmin(ctx, params.driveId);
        const result = await addDriveMember(db, {
          orgId: ctx.orgId,
          driveId: params.driveId,
          email: params.email,
          role: params.role,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...result }, null, 2) }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "member-update-role",
    "Update a member's role in the current org (requires org admin) or a specific drive in the current org (requires drive admin or org admin).",
    {
      email: z.string().describe("Email of the member"),
      role: z.enum(["viewer", "editor", "admin"]).describe("New role"),
      driveId: z.string().optional().describe("Drive ID to update role for. Omit for org role."),
    },
    async (params: { email: string; role: "viewer" | "editor" | "admin"; driveId?: string }, extra) => {
      const ctx = await getContext(extra);
      try {
        // Authorize before the email lookup so non-admins can't probe
        // whether an account exists.
        await requireMemberAdmin(ctx, params.driveId);
        const user = await getUserByEmail(db, params.email);
        if (!user) throw new Error(`User with email ${params.email} not found`);
        if (params.driveId) {
          await updateDriveMemberRole(db, { driveId: params.driveId, userId: user.id, role: params.role });
        } else {
          await updateOrgMemberRole(db, { orgId: ctx.orgId, userId: user.id, role: params.role });
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: true, email: params.email, role: params.role }, null, 2) }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "member-remove",
    "Remove a member from the current org (cascades to all drives; requires org admin) or from a specific drive in the current org only (requires drive admin or org admin).",
    {
      email: z.string().describe("Email of the member to remove"),
      driveId: z.string().optional().describe("Drive ID to remove from. Omit to remove from org."),
    },
    async (params: { email: string; driveId?: string }, extra) => {
      const ctx = await getContext(extra);
      try {
        // Authorize before the email lookup so non-admins can't probe
        // whether an account exists.
        await requireMemberAdmin(ctx, params.driveId);
        const user = await getUserByEmail(db, params.email);
        if (!user) throw new Error(`User with email ${params.email} not found`);
        if (params.driveId) {
          await removeDriveMember(db, { driveId: params.driveId, userId: user.id });
        } else {
          await removeOrgMember(db, { orgId: ctx.orgId, userId: user.id });
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: true, removed: params.email }, null, 2) }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true,
        };
      }
    }
  );
}
