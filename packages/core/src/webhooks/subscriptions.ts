// Webhook subscription lookup, authorization and public shape.
//
// The dispatcher only requires drive membership (the five ops map to
// "viewer" in OP_ROLES). These helpers enforce the real rule: a drive hook
// needs drive admin (an org admin passes too), an org hook needs org admin.

import { and, eq, isNull, or } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DB } from "../db/index.js";
import { NotFoundError } from "../errors.js";
import { requireDriveAdmin, requireOrgRole } from "../identity/rbac.js";
import type { OpContext } from "../ops/types.js";
import { isWebhookEventType, type WebhookEventType } from "./events.js";

export type WebhookScope = "drive" | "org";
export type WebhookDisabledReason = "gone" | "failing" | "manual";
export type WebhookSubscriptionRow = typeof schema.webhookSubscriptions.$inferSelect;

/** A subscription as ops return it. Never carries the secret. */
export interface PublicWebhook {
  id: string;
  scope: WebhookScope;
  driveId: string | null;
  url: string;
  description: string | null;
  eventTypes: WebhookEventType[];
  /** `file.changed` covers only paths under this "/dir/" prefix; null = all. */
  pathPrefix: string | null;
  enabled: boolean;
  disabledReason: WebhookDisabledReason | null;
  disabledAt: string | null;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** False when this server delivers nothing (AGENT_FS_WEBHOOK_WORKER unset). */
  workerEnabled: boolean;
}

/** `AGENT_FS_WEBHOOK_WORKER` is `true` or `1`. */
export function isWebhookWorkerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.AGENT_FS_WEBHOOK_WORKER?.trim().toLowerCase();
  return value === "true" || value === "1";
}

/**
 * Throw PermissionDeniedError unless the caller may manage hooks of `scope`:
 * drive admin or org admin for `"drive"`, org admin for `"org"`.
 */
export function authorizeWebhookScope(ctx: OpContext, scope: WebhookScope): void {
  if (scope === "drive") {
    requireDriveAdmin(ctx.db, { userId: ctx.userId, driveId: ctx.driveId });
  } else {
    requireOrgRole(ctx.db, { userId: ctx.userId, orgId: ctx.orgId, requiredRole: "admin" });
  }
}

export function scopeOf(row: Pick<WebhookSubscriptionRow, "driveId">): WebhookScope {
  return row.driveId ? "drive" : "org";
}

/**
 * Load a subscription visible from the caller's org and drive, then authorize
 * on its scope. An org hook must belong to `ctx.orgId`; a drive hook must also
 * belong to `ctx.driveId`. Anything else is NotFoundError, the same as a
 * missing id, so ids are no cross-tenant oracle.
 */
export function getScopedSubscription(ctx: OpContext, id: string): WebhookSubscriptionRow {
  const s = schema.webhookSubscriptions;
  const row = ctx.db
    .select()
    .from(s)
    .where(
      and(eq(s.id, id), eq(s.orgId, ctx.orgId), or(isNull(s.driveId), eq(s.driveId, ctx.driveId)))
    )
    .get();
  if (!row) {
    throw new NotFoundError(`Webhook not found: ${id}`, {
      suggestion: "Run webhook-list to see the hooks of this drive and org",
    });
  }
  authorizeWebhookScope(ctx, scopeOf(row));
  return row;
}

/** Stored `event_types`, tolerating a damaged value (it lists nothing). */
export function parseStoredEventTypes(raw: string): WebhookEventType[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t): t is WebhookEventType => typeof t === "string" && isWebhookEventType(t));
  } catch {
    return [];
  }
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function toPublic(
  row: WebhookSubscriptionRow,
  env: NodeJS.ProcessEnv = process.env
): PublicWebhook {
  return {
    id: row.id,
    scope: scopeOf(row),
    driveId: row.driveId ?? null,
    url: row.url,
    description: row.description ?? null,
    eventTypes: parseStoredEventTypes(row.eventTypes),
    pathPrefix: row.pathPrefix ?? null,
    enabled: row.enabled,
    disabledReason: row.disabledReason ?? null,
    disabledAt: iso(row.disabledAt),
    consecutiveFailures: row.consecutiveFailures,
    lastSuccessAt: iso(row.lastSuccessAt),
    lastFailureAt: iso(row.lastFailureAt),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    workerEnabled: isWebhookWorkerEnabled(env),
  };
}

/**
 * Disable a subscription. An already disabled one keeps its reason. No pending
 * delivery is sent from here on; once this has committed, the caller marks them
 * failed with `failPendingDeliveries`.
 */
export function disableSubscription(
  db: DB,
  id: string,
  reason: WebhookDisabledReason,
  now: Date = new Date()
): void {
  const s = schema.webhookSubscriptions;
  db.update(s)
    .set({ enabled: false, disabledReason: reason, disabledAt: now, updatedAt: now })
    .where(and(eq(s.id, id), eq(s.enabled, true)))
    .run();
}

/**
 * Deliveries read, failed or deleted per statement. SQLite runs on the thread
 * that serves every request, so a hook's backlog goes in batches with a turn of
 * the event loop between them.
 */
export const DELIVERY_BATCH = 500;

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Ask this in the same turn, before the statements below. As a condition inside
 * them, SQLite tests it per row, and an enabled hook costs a walk of its whole history.
 */
export const isDisabled = (db: DB, id: string): boolean =>
  db.$client.query("SELECT 1 FROM webhook_subscriptions WHERE id = ? AND enabled = 0").get(id) !== null;

// A batch is a range of created_at, so rows created in the same millisecond stay
// together. Named index: the planner could walk another hook's rows instead.
export const FAIL_BATCH_END_SQL = `SELECT created_at AS at
   FROM webhook_deliveries INDEXED BY idx_webhook_deliveries_sub
  WHERE subscription_id = $sub AND created_at > $after
  ORDER BY created_at LIMIT 1 OFFSET ${DELIVERY_BATCH - 1}`;

const FAIL_ROW = "SET status = 'failed', last_error = 'subscription disabled', lease_until = NULL";

export const FAIL_BATCH_SQL = `UPDATE webhook_deliveries INDEXED BY idx_webhook_deliveries_sub ${FAIL_ROW}
  WHERE subscription_id = $sub AND created_at > $after AND created_at <= $end AND status = 'pending'`;

// This index holds pending rows only, so the hook's old deliveries cost nothing.
export const FAIL_LEFTOVERS_SQL = `UPDATE webhook_deliveries INDEXED BY idx_webhook_deliveries_due ${FAIL_ROW}
  WHERE subscription_id = $sub AND status = 'pending'`;

export const DELETE_BATCH_SQL = `DELETE FROM webhook_deliveries WHERE rowid IN (
    SELECT rowid FROM webhook_deliveries INDEXED BY idx_webhook_deliveries_sub
     WHERE subscription_id = $sub LIMIT ${DELIVERY_BATCH})`;

/**
 * Fail the pending deliveries of a disabled subscription (`last_error =
 * 'subscription disabled'`), so no row stays pending forever. Stops when the
 * subscription is enabled or deleted meanwhile. Safe to run again: that finishes
 * a run that was cut short.
 */
export async function failPendingDeliveries(db: DB, id: string, signal?: AbortSignal): Promise<void> {
  const raw = db.$client;
  for (let after = -1; isDisabled(db, id); ) {
    const last = raw.query(FAIL_BATCH_END_SQL).get({ $sub: id, $after: after }) as { at: number } | null;
    raw.query(FAIL_BATCH_SQL).run({ $sub: id, $after: after, $end: last?.at ?? Number.MAX_SAFE_INTEGER });
    if (!last) return;
    after = last.at;
    await nextTurn();
    if (signal?.aborted) return;
  }
}

/**
 * Delete a subscription and its deliveries. It is disabled first, so a delete
 * that is cut short leaves a disabled hook that sends nothing, and the next
 * delete finishes it.
 */
export async function deleteSubscription(db: DB, id: string): Promise<void> {
  disableSubscription(db, id, "manual");
  while (db.$client.query(DELETE_BATCH_SQL).run({ $sub: id }).changes === DELIVERY_BATCH) await nextTurn();
  db.delete(schema.webhookSubscriptions).where(eq(schema.webhookSubscriptions.id, id)).run();
}
