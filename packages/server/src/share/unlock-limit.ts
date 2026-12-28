/**
 * Wrong-password lockout for password share links, in memory.
 *
 * Two windows of failure timestamps:
 * - share + client address: `perIp` failures in `perIpWindowMs` lock that pair;
 * - share, every address: `perShare` failures in `perShareWindowMs` lock the
 *   share for everyone without a session (a guesser spread over many addresses).
 *   That lets an attacker lock real viewers out of one link for a while; the
 *   owner can revoke and reissue. `tripped` tells the caller to leave an audit event.
 *
 * `begin` runs before the (slow) bcrypt check and books the attempt as a
 * failure right away, so concurrent guesses cannot all slip past the check
 * before the first one is recorded. `succeed` takes the booking back.
 *
 * Each share keeps its own failures, and only the end of their window drops them,
 * so attempts on one share never change another share's count. There is no cap on
 * tracked shares: every entry stands for a password check made in the last window.
 *
 * shortcut: counters live in this process and reset on restart; move them to
 * SQLite if the server ever runs on more than one node.
 */
export interface UnlockLimitOptions {
  perIp?: number;
  perIpWindowMs?: number;
  perShare?: number;
  perShareWindowMs?: number;
  now?: () => number;
}

/** `tripped`: this attempt was the one that locked the share for every address. */
export type UnlockAttempt = { locked: false; tripped: boolean } | { locked: true; retryAfterSeconds: number };

/** `cleared`: the address got in later, so this counts against the share only. */
interface Failure {
  at: number;
  ip: string;
  cleared?: boolean;
}

export class UnlockLimiter {
  /** Failures by share id, oldest first. The share booked longest ago comes first. */
  private readonly failures = new Map<string, Failure[]>();
  private readonly perIp: number;
  private readonly perIpWindowMs: number;
  private readonly perShare: number;
  private readonly perShareWindowMs: number;
  private readonly keepMs: number;
  private readonly now: () => number;

  constructor(opts: UnlockLimitOptions = {}) {
    this.perIp = opts.perIp ?? 5;
    this.perIpWindowMs = opts.perIpWindowMs ?? 15 * 60_000;
    this.perShare = opts.perShare ?? 50;
    this.perShareWindowMs = opts.perShareWindowMs ?? 60 * 60_000;
    this.keepMs = Math.max(this.perIpWindowMs, this.perShareWindowMs);
    this.now = opts.now ?? Date.now;
  }

  /** Book one attempt, or refuse it while the pair or the share is locked. */
  begin(shareId: string, ip: string): UnlockAttempt {
    const now = this.now();
    this.dropExpired(now);
    const all = (this.failures.get(shareId) ?? []).filter((f) => f.at > now - this.keepMs);
    const pair = all.filter((f) => f.ip === ip && !f.cleared);
    const wait = Math.max(
      lockedForMs(pair, this.perIp, this.perIpWindowMs, now),
      lockedForMs(all, this.perShare, this.perShareWindowMs, now)
    );
    if (wait > 0) return { locked: true, retryAfterSeconds: Math.ceil(wait / 1000) };

    all.push({ at: now, ip });
    // Re-insert so the share moves to the end of the Map order.
    this.failures.delete(shareId);
    this.failures.set(shareId, all);
    return { locked: false, tripped: lockedForMs(all, this.perShare, this.perShareWindowMs, now) > 0 };
  }

  /** The password was right: forget this address's failures and the booked attempt. */
  succeed(shareId: string, ip: string): void {
    const all = this.failures.get(shareId);
    if (!all) return;
    const booked = all.map((f) => f.ip).lastIndexOf(ip);
    if (booked >= 0) all.splice(booked, 1);
    for (const f of all) if (f.ip === ip) f.cleared = true;
    if (all.length === 0) this.failures.delete(shareId);
  }

  private dropExpired(now: number): void {
    for (const [shareId, all] of this.failures) {
      if (all[all.length - 1].at > now - this.keepMs) break;
      this.failures.delete(shareId);
    }
  }
}

/** Time until fewer than `limit` of these failures are inside the window; 0 or less when that is so now. */
function lockedForMs(failures: Failure[], limit: number, windowMs: number, now: number): number {
  const oldest = failures[failures.length - limit];
  return oldest ? oldest.at + windowMs - now : 0;
}
