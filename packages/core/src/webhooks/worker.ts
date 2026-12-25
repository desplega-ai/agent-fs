// Outbound webhook delivery worker: claims due rows from the
// webhook_deliveries outbox, sends them, and records the result.
//
// Tick loop adapted from desplega-ai/agent-swarm
// src/integrations/chat-sdk/relay.ts @ 2858e0940 (the `processing` guard, the
// debounced early tick, and a stop that aborts and awaits the in-flight tick).
// The event-bus wiring is replaced by the outbox's onWebhooksEnqueued callback.
// Retry jitter adapted from desplega-ai/agent-swarm
// src/workflows/retry-poller.ts @ 2858e0940 (calculateDelay), as ±20% on a
// fixed schedule instead of full jitter on an exponential one.
//
// Delivery is at least once. A claim sets a lease and counts the attempt
// before the send, so a process that dies mid-send leaves a row whose lease
// expires and is then sent again with the same webhook-id (the events.id).

import { and, eq, sql, type SQL } from "drizzle-orm";
import { schema, type DB } from "../db/index.js";
import { getWebhookSecretKey } from "./crypto/key.js";
import { decryptSecret } from "./crypto/secrets-cipher.js";
import { webhookEgressConfig, webhookFetch } from "./egress.js";
import {
  AUTO_DISABLE_AFTER_MS,
  DELIVERY_RETENTION_MS,
  LEASE_MS,
  PRUNE_INTERVAL_MS,
  retryScheduleMs,
} from "./events.js";
import { onWebhooksEnqueued } from "./outbox.js";
import { runDetached, withSpan } from "../otel.js";
import { sendWebhook, type SendWebhookResult } from "./sender.js";
import { disableSubscription, failPendingDeliveries } from "./subscriptions.js";

export const WEBHOOK_POLL_MS_ENV = "AGENT_FS_WEBHOOK_POLL_MS";
export const WEBHOOK_AUTO_DISABLE_MS_ENV = "AGENT_FS_WEBHOOK_AUTO_DISABLE_MS";
export const DEFAULT_WEBHOOK_POLL_MS = 2_000;
export const DEFAULT_WEBHOOK_BATCH = 10;
/** Debounce between an enqueue and the early tick it triggers. */
export const EARLY_TICK_DEBOUNCE_MS = 100;

export interface WebhookTickOptions {
  /** Most deliveries claimed (and so sent concurrently) per tick. Default 10. */
  batch?: number;
  /** Defaults to the egress-guarded `webhookFetch()`. */
  fetchImpl?: typeof fetch;
  /** Clock in epoch ms. Defaults to `Date.now`. */
  now?: () => number;
  /** Source of jitter in [0, 1). Defaults to `Math.random`. */
  random?: () => number;
  /** Read for the retry schedule and the auto-disable window. */
  env?: NodeJS.ProcessEnv;
  /** Per-request timeout; defaults to the sender's 15 s. */
  timeoutMs?: number;
  /** Aborted on stop: no new send starts, and in-flight sends are cut. */
  signal?: AbortSignal;
}

export interface WebhookWorkerOptions extends WebhookTickOptions {
  /** Poll interval. Defaults to `AGENT_FS_WEBHOOK_POLL_MS`, else 2 s. */
  pollMs?: number;
}

export interface WebhookTickSummary {
  claimed: number;
  delivered: number;
  /** Failed attempts that will be retried. */
  retrying: number;
  /** Rows that ended `failed` (retries exhausted, 410, or disabled). */
  failed: number;
  /** Sends cut by stop; their lease is released, so the next process resends. */
  released: number;
  /**
   * Rows not sent because the server could not decrypt the signing secret
   * (for example a lost key file). Postponed without using an attempt or
   * counting against the subscription.
   */
  deferred: number;
}

/** How long a row waits when the server cannot decrypt its signing secret. */
export const SERVER_ERROR_RETRY_MS = 60_000;

/** A claimed delivery, as `UPDATE … RETURNING` hands it back. */
export interface ClaimedDelivery {
  id: string;
  subscriptionId: string;
  eventId: string;
  payload: string;
  /** Attempts so far, including this one. */
  attempts: number;
  /** The lease this claim set; recording a result requires it to still hold. */
  leaseUntil: number;
}

const { webhookDeliveries, webhookSubscriptions } = schema;

/** The claim still holds: not re-claimed after its lease expired, nor failed by a disable meanwhile. */
function heldBy(claim: ClaimedDelivery): SQL {
  return and(
    eq(webhookDeliveries.id, claim.id),
    eq(webhookDeliveries.status, "pending"),
    eq(webhookDeliveries.leaseUntil, new Date(claim.leaseUntil))
  )!;
}

/** `round(d × U[0.8, 1.2))`: ±20% around one scheduled delay. */
export function webhookRetryJitter(delayMs: number, random: () => number = Math.random): number {
  return Math.round(delayMs * (0.8 + 0.4 * random()));
}

function autoDisableAfterMs(env: NodeJS.ProcessEnv): number {
  const raw = env[WEBHOOK_AUTO_DISABLE_MS_ENV]?.trim();
  if (raw && /^\d+$/.test(raw)) return Number(raw);
  return AUTO_DISABLE_AFTER_MS;
}

function pollMsFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env[WEBHOOK_POLL_MS_ENV]?.trim();
  if (raw && /^\d+$/.test(raw) && Number(raw) > 0) return Number(raw);
  return DEFAULT_WEBHOOK_POLL_MS;
}

/**
 * Named index: without statistics the planner takes idx_webhook_deliveries_prune
 * for `status = 'pending'`, then reads and sorts the whole backlog for each batch.
 *
 * The conditions outside the subquery repeat the ones that another claim
 * changes. On Postgres two claims can select the same row; the second one waits
 * for the first and then tests only the outer conditions again.
 */
export function claimDeliveriesSql(db: DB, opts: { now: number; batch: number }): SQL {
  const { now } = opts;
  return sql`UPDATE webhook_deliveries
    SET lease_until = ${now + LEASE_MS}, attempts = attempts + 1, last_attempt_at = ${now}
  WHERE id IN (
    SELECT d.id FROM webhook_deliveries d ${db.useIndex("idx_webhook_deliveries_due")}
      JOIN webhook_subscriptions s ON s.id = d.subscription_id
     WHERE d.status = 'pending' AND d.next_attempt_at <= ${now}
       AND (d.lease_until IS NULL OR d.lease_until < ${now})
       AND s.enabled = 1
     ORDER BY d.next_attempt_at
     LIMIT ${opts.batch})
    AND ${db.filterOnly(webhookDeliveries.status, "pending")}
    AND (lease_until IS NULL OR lease_until < ${now})
 RETURNING id, subscription_id, event_id, payload, attempts`;
}

/**
 * Lease up to `batch` due deliveries of enabled subscriptions: a pending row
 * whose `next_attempt_at` has passed and whose lease is unset or expired. The
 * claim counts the attempt, so a crash mid-send still uses one up.
 */
export async function claimDueDeliveries(db: DB, opts: { now: number; batch: number }): Promise<ClaimedDelivery[]> {
  const rows = await db.all<{
    id: string;
    subscription_id: string;
    event_id: string;
    payload: string;
    attempts: number;
  }>(claimDeliveriesSql(db, opts));
  return rows.map((r) => ({
    id: r.id,
    subscriptionId: r.subscription_id,
    eventId: r.event_id,
    payload: r.payload,
    attempts: r.attempts,
    leaseUntil: opts.now + LEASE_MS,
  }));
}

/** Enabled subscriptions, for the "worker disabled" boot warning. */
export async function countEnabledWebhookSubscriptions(db: DB): Promise<number> {
  return db.$count(webhookSubscriptions, eq(webhookSubscriptions.enabled, true));
}

type Outcome = "delivered" | "retrying" | "failed" | "released" | "deferred";

/**
 * Postpone a claimed row after a server-side error that is not the
 * receiver's fault. The attempt the claim counted is given back and the
 * subscription's failure counters stay as they are, so a lost key never
 * exhausts retries or auto-disables a hook. Fenced like `recordResult`.
 */
async function deferClaim(db: DB, claim: ClaimedDelivery, error: string, now: number): Promise<Outcome | null> {
  const { changes } = await db
    .update(webhookDeliveries)
    .set({
      attempts: sql`${webhookDeliveries.attempts} - 1`,
      nextAttemptAt: new Date(now + SERVER_ERROR_RETRY_MS),
      leaseUntil: null,
      lastError: error,
    })
    .where(heldBy(claim))
    .run();
  return changes === 0 ? null : "deferred";
}

/**
 * Record one attempt's result in one transaction. Every write is fenced on
 * the lease this tick set: if the row was re-claimed after the lease expired,
 * or failed by a disable meanwhile, this stale result changes nothing.
 */
async function recordResult(
  db: DB,
  claim: ClaimedDelivery,
  result: SendWebhookResult,
  ctx: { now: number; schedule: readonly number[]; random: () => number; autoDisableMs: number; stopped: boolean }
): Promise<Outcome | null> {
  const now = new Date(ctx.now);
  const statusCode = result.statusCode ?? null;
  const error = result.error ?? null;

  return db.transaction(async (tx) => {
    /** False when the claim no longer holds; nothing else may change then. */
    const settle = async (set: Partial<typeof webhookDeliveries.$inferInsert>): Promise<boolean> =>
      (await tx.update(webhookDeliveries).set({ ...set, leaseUntil: null }).where(heldBy(claim)).run()).changes > 0;
    const subscription = eq(webhookSubscriptions.id, claim.subscriptionId);

    if (result.ok) {
      if (!(await settle({ status: "delivered", deliveredAt: now, lastStatusCode: statusCode, lastError: null }))) return null;
      await tx
        .update(webhookSubscriptions)
        .set({ consecutiveFailures: 0, failingSince: null, lastSuccessAt: now })
        .where(subscription)
        .run();
      return "delivered";
    }

    // Stop cut the send short: the receiver may or may not have it. Release
    // the lease without blaming the receiver; the next process resends it.
    if (ctx.stopped) return (await settle({})) ? "released" : null;

    if (statusCode === 410) {
      const gone = { status: "failed", lastStatusCode: 410, lastError: "410 Gone: subscription disabled" } as const;
      if (!(await settle(gone))) return null;
      await tx.update(webhookSubscriptions).set({ lastFailureAt: now }).where(subscription).run();
      await disableSubscription(tx, claim.subscriptionId, "gone", now);
      tx.afterCommit(() => console.warn(`[webhooks] subscription ${claim.subscriptionId} answered 410 Gone; disabled`));
      return "failed";
    }

    // Any other failure: retry on schedule, or give up after the last one.
    const retryIndex = claim.attempts - 1;
    const outcome: Outcome = retryIndex < ctx.schedule.length ? "retrying" : "failed";
    const settled = await settle({
      ...(outcome === "retrying"
        ? { nextAttemptAt: new Date(ctx.now + webhookRetryJitter(ctx.schedule[retryIndex], ctx.random)) }
        : { status: "failed" as const }),
      lastStatusCode: statusCode,
      lastError: error,
    });
    if (!settled) return null;

    const sub = await tx
      .update(webhookSubscriptions)
      .set({
        consecutiveFailures: sql`${webhookSubscriptions.consecutiveFailures} + 1`,
        failingSince: sql`COALESCE(${webhookSubscriptions.failingSince}, ${ctx.now})`,
        lastFailureAt: now,
      })
      .where(subscription)
      .returning({ failingSince: webhookSubscriptions.failingSince, enabled: webhookSubscriptions.enabled })
      .get();
    const failingMs = sub?.failingSince ? ctx.now - sub.failingSince.getTime() : 0;
    if (sub?.enabled && failingMs >= ctx.autoDisableMs) {
      await disableSubscription(tx, claim.subscriptionId, "failing", now);
      tx.afterCommit(() =>
        console.warn(`[webhooks] subscription ${claim.subscriptionId} failing for ${Math.round(failingMs / 1000)} s; disabled`)
      );
      return "failed";
    }
    return outcome;
  });
}

/**
 * One pass: claim due deliveries, send them concurrently, record each
 * result. A bad row is logged and left to its lease; it never stops the pass.
 */
export async function processDueWebhooks(db: DB, opts: WebhookTickOptions = {}): Promise<WebhookTickSummary> {
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const env = opts.env ?? process.env;
  const summary: WebhookTickSummary = { claimed: 0, delivered: 0, retrying: 0, failed: 0, released: 0, deferred: 0 };
  if (opts.signal?.aborted) return summary;

  const claims = await claimDueDeliveries(db, { now: now(), batch: opts.batch ?? DEFAULT_WEBHOOK_BATCH });
  summary.claimed = claims.length;
  if (claims.length === 0) return summary;

  const schedule = retryScheduleMs(env);
  const autoDisableMs = autoDisableAfterMs(env);
  const fetchImpl = opts.fetchImpl ?? webhookFetch({ env });

  // Each subscription's url and secret, decrypted once per tick.
  const subs = new Map<string, { url: string; secret: string } | { error: string }>();
  for (const subscriptionId of new Set(claims.map((c) => c.subscriptionId))) {
    const row = await db
      .select({ url: webhookSubscriptions.url, secretCiphertext: webhookSubscriptions.secretCiphertext })
      .from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.id, subscriptionId))
      .get();
    if (!row) continue; // Deleted after the claim; its deliveries cascaded away.
    try {
      subs.set(subscriptionId, {
        url: row.url,
        secret: decryptSecret(row.secretCiphertext, await getWebhookSecretKey(db)),
      });
    } catch (err) {
      const error = `cannot decrypt the signing secret: ${err instanceof Error ? err.message : String(err)}`;
      console.error(
        `[webhooks] subscription ${subscriptionId}: ${error}. Its deliveries wait; check AGENT_FS_SECRETS_KEY or the key file.`
      );
      subs.set(subscriptionId, { error });
    }
  }

  await Promise.all(
    claims.map(async (claim) => {
      try {
        const sub = subs.get(claim.subscriptionId);
        if (!sub) return;
        if ("error" in sub) {
          const outcome = await deferClaim(db, claim, sub.error, now());
          if (outcome) summary[outcome] += 1;
          return;
        }
        let result: SendWebhookResult;
        if (opts.signal?.aborted) {
          result = { ok: false, error: "aborted", durationMs: 0 };
        } else {
          result = await withSpan("webhook deliver", async (span) => {
            const sent = await sendWebhook({
              url: sub.url,
              secret: sub.secret,
              webhookId: claim.eventId,
              body: claim.payload,
              fetchImpl,
              now,
              ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
              ...(opts.signal ? { signal: opts.signal } : {}),
            });
            // Never the URL: a receiver's address can hold a secret.
            span.setAttributes({ "http.response.status_code": sent.statusCode });
            if (!sent.ok) span.recordError({ name: sent.statusCode ? String(sent.statusCode) : "send_failed" });
            return sent;
          }, { kind: "client" });
        }
        const outcome = await recordResult(db, claim, result, {
          now: now(),
          schedule,
          random,
          autoDisableMs,
          stopped: opts.signal?.aborted ?? false,
        });
        if (outcome) summary[outcome] += 1;
        // Does nothing unless this result disabled the subscription.
        if (outcome === "failed") await failPendingDeliveries(db, claim.subscriptionId, opts.signal);
      } catch (err) {
        console.error(
          `[webhooks] delivery ${claim.id} failed to record (lease expires, then it is retried):`,
          err
        );
      }
    })
  );
  return summary;
}

// IN rather than `!= 'pending'` (the same set, by the status CHECK): the
// planner can only search idx_webhook_deliveries_prune with an IN.
export function pruneDeliveriesSql(cutoff: number): SQL {
  return sql`DELETE FROM webhook_deliveries WHERE id IN (
    SELECT id FROM webhook_deliveries
     WHERE status IN ('delivered', 'failed') AND created_at < ${cutoff} LIMIT ${PRUNE_BATCH})`;
}

/** Rows deleted per turn of the event loop: SQLite runs on the thread that serves every request. */
export const PRUNE_BATCH = 500;

/**
 * Delete delivered and failed rows created more than 30 days before `now`.
 * Pending rows are kept whatever their age: they are still owed a send.
 * Returns the number of rows deleted. After an abort the next prune does the rest.
 */
export async function pruneWebhookDeliveries(
  db: DB,
  opts: { now?: number; signal?: AbortSignal } = {}
): Promise<number> {
  const cutoff = (opts.now ?? Date.now()) - DELIVERY_RETENTION_MS;
  for (let deleted = 0; ; ) {
    const { changes } = await db.run(pruneDeliveriesSql(cutoff));
    deleted += changes;
    if (changes < PRUNE_BATCH) return deleted;
    await new Promise((resolve) => setImmediate(resolve));
    if (opts.signal?.aborted) return deleted;
  }
}

// --- Loop -------------------------------------------------------------------

let interval: ReturnType<typeof setInterval> | undefined;
let pruneInterval: ReturnType<typeof setInterval> | undefined;
let earlyTick: ReturnType<typeof setTimeout> | undefined;
let processing: Promise<void> | undefined;
/** The latest {@link hourly} run. */
let upkeep: Promise<void> | undefined;
let stopController: AbortController | undefined;
let unregisterEnqueued: (() => void) | undefined;
let workerDb: DB | undefined;
let workerOpts: WebhookWorkerOptions = {};

async function tick(): Promise<void> {
  if (processing || !workerDb) return;
  const db = workerDb;
  let full = false;
  processing = (async () => {
    try {
      const batch = workerOpts.batch ?? DEFAULT_WEBHOOK_BATCH;
      const summary = await processDueWebhooks(db, { ...workerOpts, batch, signal: stopController?.signal });
      // A full batch means a backlog: go again soon instead of a whole poll later.
      full = summary.claimed >= batch;
    } catch (err) {
      console.error("[webhooks] delivery tick failed:", err);
    }
  })();
  try {
    await processing;
  } finally {
    processing = undefined;
  }
  if (full) scheduleEarlyTick();
}

async function prune(): Promise<void> {
  if (!workerDb) return;
  try {
    const deleted = await pruneWebhookDeliveries(workerDb, { now: (workerOpts.now ?? Date.now)(), signal: stopController?.signal });
    if (deleted > 0) console.log(`[webhooks] pruned ${deleted} deliveries older than 30 days`);
  } catch (err) {
    console.error("[webhooks] delivery prune failed:", err);
  }
}

/** Fail the pending deliveries of disabled hooks that a crash or an error left behind. */
async function finishDisables(): Promise<void> {
  const db = workerDb;
  const signal = stopController?.signal;
  if (!db) return;
  try {
    const disabled = await db.select({ id: webhookSubscriptions.id }).from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.enabled, false)).all();
    for (const { id } of disabled) {
      await failPendingDeliveries(db, id, signal);
      await Bun.sleep(0);
      if (signal?.aborted) return;
    }
  } catch (err) {
    console.error("[webhooks] failing the deliveries of disabled webhooks failed:", err);
  }
}

function hourly(): void {
  upkeep = prune().then(finishDisables);
}

function scheduleEarlyTick(): void {
  if (!interval || earlyTick) return;
  earlyTick = setTimeout(() => {
    earlyTick = undefined;
    void tick();
  }, EARLY_TICK_DEBOUNCE_MS);
}

/**
 * Start delivering. Idempotent. Throws on an invalid
 * `AGENT_FS_WEBHOOK_ALLOWED_HOSTS`, so a misconfigured server fails at boot
 * rather than silently delivering nothing. An enqueue triggers an early tick.
 * At start and then once an hour it prunes the delivery log and finishes
 * interrupted disables.
 */
export function startWebhookWorker(db: DB, opts: WebhookWorkerOptions = {}): void {
  if (interval) return;
  const env = opts.env ?? process.env;
  webhookEgressConfig(env);
  workerDb = db;
  workerOpts = opts;
  stopController = new AbortController();
  unregisterEnqueued = onWebhooksEnqueued(() => runDetached(scheduleEarlyTick));
  interval = setInterval(() => void tick(), opts.pollMs ?? pollMsFromEnv(env));
  interval.unref?.();
  pruneInterval = setInterval(hourly, PRUNE_INTERVAL_MS);
  pruneInterval.unref?.();
  hourly();
  void tick();
}

/**
 * Stop delivering: no new tick or send starts, in-flight sends are aborted
 * (their leases are released, so a restart resends them), and the returned
 * promise settles when the in-flight tick has recorded its results. Shutdown
 * should still race it with its own deadline.
 */
export async function stopWebhookWorker(): Promise<void> {
  stopController?.abort();
  if (interval) clearInterval(interval);
  interval = undefined;
  if (pruneInterval) clearInterval(pruneInterval);
  pruneInterval = undefined;
  if (earlyTick) clearTimeout(earlyTick);
  earlyTick = undefined;
  unregisterEnqueued?.();
  unregisterEnqueued = undefined;
  await Promise.all([processing, upkeep]);
  workerDb = undefined;
  workerOpts = {};
}

/** True while the worker loop is started. */
export function isWebhookWorkerRunning(): boolean {
  return interval !== undefined;
}

/** Test hook: one pass with injected clock, fetch and jitter; no timers. */
export function runWebhookTickForTests(db: DB, opts: WebhookTickOptions = {}): Promise<WebhookTickSummary> {
  return processDueWebhooks(db, opts);
}
