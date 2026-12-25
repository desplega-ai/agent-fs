import { and, count, desc, eq, inArray } from "drizzle-orm";
import { creationOrder, schema } from "../db/index.js";
import { ValidationError } from "../errors.js";
import type {
  CommentNotificationEntry,
  CommentNotificationListParams,
  CommentNotificationListResult,
  CommentNotificationReadParams,
  CommentNotificationReadResult,
  OpContext,
} from "./types.js";
import {
  COMMENT_MENTION_EVENT,
  COMMENT_NOTIFICATION_EVENT,
} from "./comment-mentions.js";

const NOTIFICATION_TYPES = {
  comment: COMMENT_NOTIFICATION_EVENT,
  mention: COMMENT_MENTION_EVENT,
} as const;
const DEFAULT_LIMIT = 50;
const READ_BATCH_SIZE = 500;

function notificationScope(ctx: OpContext, types: string[]) {
  return [
    eq(schema.events.orgId, ctx.orgId),
    inArray(schema.events.type, types),
    eq(schema.events.resourceType, "comment"),
    eq(schema.events.target, ctx.userId),
    eq(schema.comments.orgId, ctx.orgId),
    eq(schema.comments.driveId, ctx.driveId),
    eq(schema.comments.isDeleted, false),
  ];
}

export async function commentNotificationList(
  ctx: OpContext,
  params: CommentNotificationListParams
): Promise<CommentNotificationListResult> {
  const types = [...new Set(params.kinds ?? ["comment" as const])].map(
    (kind) => NOTIFICATION_TYPES[kind]
  );

  const unread = await ctx.db
    .select({ value: count() })
    .from(schema.events)
    .innerJoin(
      schema.comments,
      and(
        eq(schema.events.resourceId, schema.comments.id),
        eq(schema.events.resourceType, "comment")
      )
    )
    .where(
      and(
        ...notificationScope(ctx, types),
        eq(schema.events.status, "created")
      )
    )
    .get();
  const unreadCount = Number(unread?.value ?? 0);

  // Newest first within one status. The inbox index is already in that order
  // for one type and status, so a page reads only its own rows; one query over
  // both statuses sorted the user's whole inbox on every poll.
  const page = async (status: "created" | "ack", limit: number, offset: number) => {
    if (limit <= 0) return [];
    const perType = await Promise.all(types.map((type) => ctx.db
        .select({
          id: schema.events.id,
          type: schema.events.type,
          commentId: schema.comments.id,
          parentId: schema.comments.parentId,
          path: schema.comments.path,
          body: schema.comments.body,
          actor: schema.events.actor,
          createdAt: schema.events.createdAt,
          status: schema.events.status,
        })
        .from(schema.events)
        .innerJoin(
          schema.comments,
          and(
            eq(schema.events.resourceId, schema.comments.id),
            eq(schema.events.resourceType, "comment")
          )
        )
        .where(and(...notificationScope(ctx, [type]), eq(schema.events.status, status)))
        .orderBy(desc(schema.events.createdAt), creationOrder(schema.events))
        .limit(offset + limit)
        .all()));
    return perType
      .flat()
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(offset, offset + limit);
  };

  // Keep every unread item reachable even when the inbox contains more than
  // one page of already-read history: all unread first, then the read ones.
  const limit = params.limit ?? DEFAULT_LIMIT;
  const offset = params.offset ?? 0;
  const rows = await page("created", limit, offset);
  if (!params.unreadOnly) {
    rows.push(...await page("ack", limit - rows.length, Math.max(0, offset - unreadCount)));
  }

  const notifications: CommentNotificationEntry[] = rows.map((row) => ({
    id: row.id,
    kind: row.type === NOTIFICATION_TYPES.mention ? "mention" : "comment",
    commentId: row.commentId,
    parentId: row.parentId ?? undefined,
    path: row.path,
    body: row.body,
    actor: row.actor,
    createdAt: row.createdAt,
    read: row.status === "ack",
  }));

  // Match comment-list: names travel with the payload, because the org member
  // directory a client could resolve them from is admin-only.
  const actorIds = [...new Set(notifications.map((entry) => entry.actor))];
  if (actorIds.length) {
    const users = await ctx.db
      .select({ id: schema.users.id, displayName: schema.users.displayName })
      .from(schema.users)
      .where(ctx.db.oneOf(schema.users.id, actorIds))
      .all();
    const names = new Map(users.map((user) => [user.id, user.displayName]));
    for (const entry of notifications) {
      entry.actorDisplayName = names.get(entry.actor) ?? undefined;
    }
  }

  return {
    notifications,
    unreadCount,
  };
}

export async function commentNotificationRead(
  ctx: OpContext,
  params: CommentNotificationReadParams
): Promise<CommentNotificationReadResult> {
  if (params.all === true && params.ids && params.ids.length > 0) {
    throw new ValidationError("Provide notification IDs or set all=true, not both", {
      suggestion: "Remove ids to mark all notifications, or omit all to mark selected IDs",
    });
  }

  if (params.all !== true && (!params.ids || params.ids.length === 0)) {
    throw new ValidationError("Provide notification IDs or set all=true", {
      suggestion: "Pass ids: [...] to mark selected notifications, or all: true",
    });
  }

  const types = params.all
    ? (params.kinds ?? ["comment"]).map((kind) => NOTIFICATION_TYPES[kind])
    : Object.values(NOTIFICATION_TYPES);
  const conditions = [
    ...notificationScope(ctx, types),
    eq(schema.events.status, "created"),
  ];

  if (!params.all) {
    const ids = params.ids ?? [];
    if (ids.length === 0) {
      return { markedRead: 0 };
    }
    conditions.push(ctx.db.oneOf(schema.events.id, ids));
  }

  // Resolve IDs through the comments join first. Events do not carry drive_id,
  // so updating only by event ID/target would allow a known ID from another
  // drive to cross the active drive boundary.
  const scopedIds = (await ctx.db
    .select({ id: schema.events.id })
    .from(schema.events)
    .innerJoin(
      schema.comments,
      and(
        eq(schema.events.resourceId, schema.comments.id),
        eq(schema.events.resourceType, "comment")
      )
    )
    .where(and(...conditions))
    .all())
    .map((row) => row.id);

  let markedRead = 0;
  for (let offset = 0; offset < scopedIds.length; offset += READ_BATCH_SIZE) {
    const batch = scopedIds.slice(offset, offset + READ_BATCH_SIZE);
    const updated = await ctx.db
      .update(schema.events)
      .set({ status: "ack" })
      .where(
        and(
          ctx.db.oneOf(schema.events.id, batch),
          eq(schema.events.orgId, ctx.orgId),
          eq(schema.events.target, ctx.userId),
          inArray(schema.events.type, types),
          eq(schema.events.status, "created")
        )
      )
      .returning({ id: schema.events.id })
      .all();
    markedRead += updated.length;
  }

  return { markedRead };
}
