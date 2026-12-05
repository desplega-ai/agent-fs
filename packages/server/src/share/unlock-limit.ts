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
 * shortcut: counters live in this process and reset on restart; move them to
 * SQLite if the server ever runs on more than one node.
 */
export interface UnlockLimitOptions {
  perIp?: number;
  perIpWindowMs?: number;
  perShare?: number;
  perShareWindowMs?: number;
  /** Bound on tracked keys; the oldest key is evicted past it. */
  maxKeys?: number;
  now?: () => number;
}

/** `tripped`: this attempt was the one that locked the share for every address. */
export type UnlockAttempt = { locked: false; tripped: boolean } | { locked: true; retryAfterSeconds: number };

export class UnlockLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly perIp: number;
  private readonly perIpWindowMs: number;
  private readonly perShare: number;
  private readonly perShareWindowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: UnlockLimitOptions = {}) {
    this.perIp = opts.perIp ?? 5;
    this.perIpWindowMs = opts.perIpWindowMs ?? 15 * 60_000;
    this.perShare = opts.perShare ?? 50;
    this.perShareWindowMs = opts.perShareWindowMs ?? 60 * 60_000;
    this.maxKeys = opts.maxKeys ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  /** Book one attempt, or refuse it while the pair or the share is locked. */
  begin(shareId: string, ip: string): UnlockAttempt {
    const now = this.now();
    const pairKey = `ip:${shareId}:${ip}`;
    const shareKey = `share:${shareId}`;
    const pair = this.recent(pairKey, now, this.perIpWindowMs);
    const all = this.recent(shareKey, now, this.perShareWindowMs);
    const waitPair = pair.length >= this.perIp ? pair[pair.length - this.perIp] + this.perIpWindowMs - now : 0;
    const waitShare = all.length >= this.perShare ? all[all.length - this.perShare] + this.perShareWindowMs - now : 0;
    const wait = Math.max(waitPair, waitShare);
    if (wait > 0) return { locked: true, retryAfterSeconds: Math.ceil(wait / 1000) };

    this.push(pairKey, pair, now);
    this.push(shareKey, all, now);
    return { locked: false, tripped: all.length === this.perShare };
  }

  /** The password was right: forget this address's failures and the booked attempt. */
  succeed(shareId: string, ip: string): void {
    this.failures.delete(`ip:${shareId}:${ip}`);
    const all = this.failures.get(`share:${shareId}`);
    all?.pop();
  }

  private recent(key: string, now: number, windowMs: number): number[] {
    const kept = (this.failures.get(key) ?? []).filter((at) => at > now - windowMs);
    if (kept.length) this.failures.set(key, kept);
    else this.failures.delete(key);
    return kept;
  }

  private push(key: string, list: number[], now: number): void {
    list.push(now);
    // Re-insert so Map order is least recently used first.
    this.failures.delete(key);
    this.failures.set(key, list);
    while (this.failures.size > this.maxKeys) {
      this.failures.delete(this.failures.keys().next().value!);
    }
  }
}
