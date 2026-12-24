import { eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import { ValidationError } from "../errors.js";
import { listDriveMembersPublic } from "../identity/drives.js";
import type { CommentEntry, OpContext } from "./types.js";

type Mention = NonNullable<CommentEntry["mentions"]>[number];

export const COMMENT_NOTIFICATION_EVENT = "comment_notification";
export const COMMENT_MENTION_EVENT = "comment_mention";

export async function resolveMentions(ctx: OpContext, raw: string[]): Promise<string[]> {
  const members = await listDriveMembersPublic(ctx.db, ctx.driveId);
  const byId = new Map(members.map((member) => [member.userId, member.userId]));
  const byEmail = new Map<string, string[]>();
  for (const member of members) {
    const email = member.email.toLowerCase();
    const userIds = byEmail.get(email) ?? [];
    userIds.push(member.userId);
    byEmail.set(email, userIds);
  }
  const resolved = new Set<string>();

  for (const entry of raw) {
    let userId = byId.get(entry);
    if (!userId) {
      const matches = byEmail.get(entry.toLowerCase());
      if (matches && matches.length > 1) {
        throw new ValidationError(
          `Mention email matches multiple drive members: ${entry}`,
          {
            field: "mentions",
            suggestion: "Use a user ID to select the intended drive member",
          }
        );
      }
      userId = matches?.[0];
    }
    if (!userId) {
      throw new ValidationError(
        `Mention target is not a member of this drive: ${entry}`,
        { field: "mentions" }
      );
    }
    if (userId !== ctx.userId) resolved.add(userId);
  }

  return [...resolved];
}

export async function saveMentions(
  ctx: OpContext,
  commentId: string,
  userIds: string[]
): Promise<string[]> {
  if (userIds.length === 0) return [];

  return (await ctx.db
    .insert(schema.commentMentions)
    .values(
      userIds.map((userId) => ({
        commentId,
        userId,
        createdAt: new Date(),
      }))
    )
    .onConflictDoNothing()
    .returning({ userId: schema.commentMentions.userId })
    .all())
    .map((row) => row.userId);
}

export async function emitMentionNotifications(
  ctx: OpContext,
  params: {
    commentId: string;
    path: string;
    parentId?: string;
    userIds: string[];
    createdAt: Date;
  }
): Promise<Array<{ id: string; userId: string }>> {
  return emitCommentNotificationEvents(ctx, {
    eventType: COMMENT_MENTION_EVENT,
    commentId: params.commentId,
    userIds: params.userIds,
    metadata: { path: params.path, parentId: params.parentId },
    createdAt: params.createdAt,
  });
}

export async function emitCommentNotificationEvents(
  ctx: OpContext,
  params: {
    eventType: typeof COMMENT_NOTIFICATION_EVENT | typeof COMMENT_MENTION_EVENT;
    commentId: string;
    userIds: string[];
    metadata: Record<string, unknown>;
    createdAt: Date;
  }
): Promise<Array<{ id: string; userId: string }>> {
  if (params.userIds.length === 0) return [];

  // Ids are generated here so callers (the webhook outbox) can reference them.
  const ids = params.userIds.map((userId) => ({ id: crypto.randomUUID(), userId }));
  await ctx.db
    .insert(schema.events)
    .values(
      ids.map(({ id, userId }) => ({
        id,
        orgId: ctx.orgId,
        type: params.eventType,
        resourceType: "comment",
        resourceId: params.commentId,
        actor: ctx.userId,
        target: userId,
        status: "created" as const,
        metadata: JSON.stringify(params.metadata),
        createdAt: params.createdAt,
      }))
    )
    .run();
  return ids;
}

export async function addMentions<T extends { id: string; mentions?: CommentEntry["mentions"] }>(
  ctx: OpContext,
  entries: T[]
): Promise<T[]> {
  const commentIds = entries.map((entry) => entry.id);
  if (commentIds.length === 0) return entries;

  const rows = await ctx.db
    .select({
      commentId: schema.commentMentions.commentId,
      userId: schema.users.id,
      email: schema.users.email,
      displayName: schema.users.displayName,
    })
    .from(schema.commentMentions)
    .innerJoin(schema.users, eq(schema.commentMentions.userId, schema.users.id))
    .where(ctx.db.oneOf(schema.commentMentions.commentId, commentIds))
    .orderBy(schema.commentMentions.createdAt, schema.commentMentions.userId)
    .all();

  const mentions = new Map<string, Mention[]>();
  for (const row of rows) {
    const entries = mentions.get(row.commentId) ?? [];
    entries.push({
      userId: row.userId,
      email: row.email,
      displayName: row.displayName,
    });
    mentions.set(row.commentId, entries);
  }
  for (const entry of entries) {
    const commentMentions = mentions.get(entry.id);
    if (commentMentions?.length) entry.mentions = commentMentions;
  }
  return entries;
}
