import { createHash, randomBytes } from "node:crypto";
import { and, eq, exists, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DB } from "../db/index.js";
import type { OpContext } from "./types.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { getS3Key } from "./versioning.js";
import { assertPathInsideDrive, normalizePath, normalizePrefix } from "./paths.js";
import { resolvePathKind } from "./path-kind.js";
import { withPathLock } from "./path-lock.js";
import { NotFoundError, PermissionDeniedError, ValidationError } from "../errors.js";
import { getUserDriveRole, getUserOrgRole } from "../identity/rbac.js";

/** Default lifetime of a share link: 24 hours. */
export const SHARE_DEFAULT_TTL_SECONDS = 86_400;
/** Longest a share link with an expiry may live: 7 days. */
export const SHARE_MAX_TTL_SECONDS = 604_800;
/**
 * What `expires_at` holds for a link that never expires. The column is NOT
 * NULL and every guard compares it (`consumeShareView`, the view grant, the
 * presigned-URL cap), so a far-future date keeps them all working unchanged;
 * `never_expires` is the flag that callers read, and the API reports
 * `expiresAt: null` for such links.
 */
export const SHARE_NEVER_EXPIRES_AT = new Date(Date.UTC(2999, 0, 1));
/**
 * How long a view-limited link's file bytes (`/share/:token/raw`, `/download`)
 * stay reachable for the page view that was counted. The page has to be able
 * to load its embed and Download button after it spent the view, but the
 * credential for that is issued with the view, so a spent token cannot fetch
 * bytes on its own. Capped to the share's own remaining lifetime.
 */
export const SHARE_VIEW_GRANT_TTL_SECONDS = 3_600;
/**
 * How long the session of a password link lasts after a correct password:
 * refreshes, the embed and Download work without asking again or spending a
 * view. Capped to the share's own remaining lifetime.
 */
export const SHARE_UNLOCK_TTL_SECONDS = 43_200;

/** 32 random bytes → 256 bits of entropy, base64url → 43 chars. */
const TOKEN_BYTES = 32;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function generateShareToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** Cheap shape check so junk paths never reach the database. */
export function isWellFormedShareToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

/** SHA-256 hex of the token. This is the only form that is ever stored. */
export function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Accept a bare token or a full share or site URL (`https://host/share/<token>?x=1`,
 * `https://host/site/<token>/`) and return the token, or null when the input is
 * not a well-formed token.
 */
export function extractShareToken(input: string): string | null {
  const trimmed = input.trim();
  const match = /\/(?:share|site)\/([^/?#]+)/.exec(trimmed);
  const candidate = match ? match[1] : trimmed;
  return isWellFormedShareToken(candidate) ? candidate : null;
}

export interface ShareRecord {
  id: string;
  orgId: string;
  driveId: string;
  /** For a site share, the folder (normalized like a file path: `/site`, or `/` for the drive root). */
  path: string;
  kind: ShareKind;
  /** {@link SHARE_NEVER_EXPIRES_AT} when `neverExpires`. */
  expiresAt: Date;
  /** The link ends only when revoked, when its file is deleted or moved, or at `maxViews`. */
  neverExpires: boolean;
  maxViews: number | null;
  views: number;
  lastViewedAt: Date | null;
  createdBy: string;
  createdAt: Date;
  revokedAt: Date | null;
  /** bcrypt hash when the link has a password. Server-side only: never put it in a response. */
  passwordHash: string | null;
}

/** `file`: one file, opened at /share/<token>. `site`: a folder, served at /site/<token>/. */
export type ShareKind = "file" | "site";

export type ShareState = "active" | "revoked" | "expired" | "exhausted";

function toRecord(row: typeof schema.shares.$inferSelect): ShareRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    driveId: row.driveId,
    path: row.path,
    kind: row.kind === "site" ? "site" : "file",
    expiresAt: row.expiresAt,
    neverExpires: row.neverExpires,
    maxViews: row.maxViews,
    views: row.views,
    lastViewedAt: row.lastViewedAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    passwordHash: row.passwordHash ?? null,
  };
}

export async function findShareByToken(db: DB, token: string): Promise<ShareRecord | null> {
  if (!isWellFormedShareToken(token)) return null;
  const row = await db
    .select()
    .from(schema.shares)
    .where(eq(schema.shares.tokenHash, hashShareToken(token)))
    .get();
  return row ? toRecord(row) : null;
}

/** Why a share can or cannot be opened right now. Read-only; never counts a view. */
export function getShareState(
  share: Pick<ShareRecord, "revokedAt" | "expiresAt" | "maxViews" | "views">,
  now: Date = new Date()
): ShareState {
  if (share.revokedAt) return "revoked";
  if (share.expiresAt.getTime() <= now.getTime()) return "expired";
  if (share.maxViews !== null && share.views >= share.maxViews) return "exhausted";
  return "active";
}

/**
 * Atomically spend one view. The revoked / expired / view-limit guards live in
 * the same UPDATE as the increment, so two concurrent requests can never both
 * take the last view and a revoke can never lose a race against a view.
 *
 * Note `max_views IS NULL OR views < max_views`: an unlimited link has a NULL
 * limit, and `views < NULL` is never true.
 *
 * `now` must be the time of THIS call, not one captured before an await: the
 * `expires_at > now` guard is only as fresh as the value passed in.
 *
 * Returns the share with its updated counters, or null when the link cannot be
 * opened (unknown, revoked, expired or used up).
 */
export async function consumeShareView(
  db: DB | Tx,
  token: string,
  now: Date = new Date()
): Promise<ShareRecord | null> {
  if (!isWellFormedShareToken(token)) return null;
  const row = await db
    .update(schema.shares)
    .set({ views: sql`${schema.shares.views} + 1`, lastViewedAt: now })
    .where(
      and(
        eq(schema.shares.tokenHash, hashShareToken(token)),
        isNull(schema.shares.revokedAt),
        gt(schema.shares.expiresAt, now),
        or(
          isNull(schema.shares.maxViews),
          lt(schema.shares.views, schema.shares.maxViews)
        )
      )
    )
    .returning()
    .get();
  return row ? toRecord(row) : null;
}

/** A drizzle transaction handle: the same query builder as {@link DB}. */
type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];

export interface ShareViewGrant {
  /** Bearer credential for the byte routes. Shown once; only its hash is stored. */
  token: string;
  expiresAt: Date;
}

export interface OpenedShareView {
  share: ShareRecord;
  /** Set for view-limited links only; unlimited links need no grant. */
  grant: ShareViewGrant | null;
}

/**
 * Spend one view and, for a view-limited link, mint the grant that this view's
 * page uses to fetch the file bytes. Both happen in one transaction, so a
 * counted view always has its grant and a refused view never has one.
 *
 * The grant expires at the earlier of `SHARE_VIEW_GRANT_TTL_SECONDS` from now
 * and the share's own expiry. Expired grants are purged here, so the table
 * stays bounded by the views handed out in the last hour.
 */
export async function openShareView(
  db: DB,
  token: string,
  now: Date = new Date()
): Promise<OpenedShareView | null> {
  return db.transaction(async (tx) => {
    const share = await consumeShareView(tx, token, now);
    if (!share) return null;

    await tx.delete(schema.shareViewGrants).where(lte(schema.shareViewGrants.expiresAt, now)).run();
    if (share.maxViews === null) return { share, grant: null };
    return { share, grant: await mintGrant(tx, share, now, SHARE_VIEW_GRANT_TTL_SECONDS) };
  });
}

async function mintGrant(tx: Tx, share: ShareRecord, now: Date, ttlSeconds: number): Promise<ShareViewGrant> {
  // Second precision, like every timestamp column here. Rounding down can only
  // shorten the grant.
  const nowSeconds = Math.floor(now.getTime() / 1000) * 1000;
  const expiresAt = new Date(Math.min(nowSeconds + ttlSeconds * 1000, share.expiresAt.getTime()));
  const grantToken = generateShareToken();
  await tx.insert(schema.shareViewGrants)
    .values({
      grantHash: hashShareToken(grantToken),
      shareId: share.id,
      expiresAt,
      createdAt: now,
    })
    .run();
  return { token: grantToken, expiresAt };
}

/**
 * A correct password was given: spend one view and mint the session grant
 * (`SHARE_UNLOCK_TTL_SECONDS`) that the page, `/raw` and `/download` accept
 * instead of a password, in one transaction like {@link openShareView}. So a
 * password link's `maxViews` counts sessions, not page loads. Null when the
 * view could not be spent (revoked, expired or used up). The caller verifies
 * the password first.
 */
export async function unlockShare(db: DB, token: string, now: Date = new Date()): Promise<OpenedShareView | null> {
  return db.transaction(async (tx) => {
    const share = await consumeShareView(tx, token, now);
    if (!share) return null;
    await tx.delete(schema.shareViewGrants).where(lte(schema.shareViewGrants.expiresAt, now)).run();
    return { share, grant: await mintGrant(tx, share, now, SHARE_UNLOCK_TTL_SECONDS) };
  });
}

export type ShareByteAccess =
  | { ok: true; share: ShareRecord }
  | { ok: false; reason: "not_found" | "gone" | "grant_required" };

/**
 * May the file bytes of this share be fetched right now? Read-only.
 *
 * - unlimited link: the token is enough while the link is active. It already
 *   opens the page as often as its holder likes, so bytes add no new exposure.
 * - view-limited or password link: the token is NOT enough. The request must carry the
 *   grant issued with a counted view of this very share, unexpired. A used-up
 *   link therefore never serves bytes to anyone who only holds the token, and
 *   an unspent one serves them only to a client that opened a view.
 *
 * A revoked or expired share refuses everything, grant or not. `now` must be
 * the time of this call.
 */
export async function authorizeShareBytes(
  db: DB,
  token: string,
  grant: string | null | undefined,
  now: Date = new Date()
): Promise<ShareByteAccess> {
  const share = await findShareByToken(db, token);
  if (!share) return { ok: false, reason: "not_found" };

  const state = getShareState(share, now);
  if (state === "revoked" || state === "expired") return { ok: false, reason: "gone" };
  if (share.maxViews === null && share.passwordHash === null) return { ok: true, share };

  const denied = state === "exhausted" ? "gone" : "grant_required";
  if (!grant || !isWellFormedShareToken(grant)) return { ok: false, reason: denied };

  const row = await db
    .select({ shareId: schema.shareViewGrants.shareId })
    .from(schema.shareViewGrants)
    .where(
      and(
        eq(schema.shareViewGrants.grantHash, hashShareToken(grant)),
        eq(schema.shareViewGrants.shareId, share.id),
        gt(schema.shareViewGrants.expiresAt, now)
      )
    )
    .get();
  return row ? { ok: true, share } : { ok: false, reason: denied };
}

/**
 * How many seconds a presigned URL for this share may live: `capSeconds`, or
 * what is left of the share, whichever is shorter. No floor above the
 * remaining time, so a URL never outlives the link it was issued for. Returns
 * null once less than a second is left: nothing should be issued then.
 *
 * `at` must be the moment of issuing, not a timestamp taken before an await.
 */
export function capUrlTtlSeconds(
  share: ShareRecord,
  capSeconds: number,
  at: Date = new Date()
): number | null {
  const remaining = Math.floor((share.expiresAt.getTime() - at.getTime()) / 1000);
  const ttl = Math.min(capSeconds, remaining);
  return ttl >= 1 ? ttl : null;
}

/**
 * The lifetime a SigV4 presigned URL was signed for and when it stops working
 * (the signing time plus that lifetime), both read off its query. Null when the
 * URL carries either in a form that cannot be read, so they cannot be proven.
 */
export function presignedUrlExpiry(url: string): { expiresIn: number; expiresAt: Date } | null {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return null;
  }
  const signed = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(params.get("X-Amz-Date") ?? "");
  const lifetime = params.get("X-Amz-Expires");
  if (!signed || lifetime === null || !/^\d+$/.test(lifetime)) return null;
  const [year, month, day, hour, minute, second] = signed.slice(1).map(Number);
  const expiresIn = Number(lifetime);
  return { expiresIn, expiresAt: new Date(Date.UTC(year, month - 1, day, hour, minute, second) + expiresIn * 1000) };
}

/** When a SigV4 presigned URL stops working; null when that cannot be proven (see `presignedUrlExpiry`). */
export function presignedUrlDeadline(url: string): Date | null {
  return presignedUrlExpiry(url)?.expiresAt ?? null;
}

/**
 * The lifetime to report for a presigned URL: its own, since storage may sign
 * for less than asked (AgentS3Client caps a URL at its credentials' expiry),
 * or `askedSeconds` from now for a URL that carries none.
 */
export function presignedUrlLifetime(url: string, askedSeconds: number): { expiresIn: number; expiresAt: string } {
  const own = presignedUrlExpiry(url);
  return own
    ? { expiresIn: own.expiresIn, expiresAt: own.expiresAt.toISOString() }
    : { expiresIn: askedSeconds, expiresAt: new Date(Date.now() + askedSeconds * 1000).toISOString() };
}

/**
 * Presign a share's file so the URL cannot outlive the share. Signing is
 * asynchronous and a signer stamps the URL with the time it gets to it, so a
 * TTL sized from the clock before the await can run past the share by however
 * long signing took. One reading of the clock therefore fixes both the TTL and
 * the signing timestamp handed to the signer: the URL then dies at
 * `signedAt + ttl <= expiresAt`, whatever the latency.
 *
 * The deadline is then read back off the URL and the URL is withheld unless it
 * is provably within the share's expiry, so a signer that ignores the pinned
 * timestamp fails closed. Null means nothing may be released: no time left, or
 * no proof. The caller still has to authorize again after this returns, since
 * a revoke can land while signing.
 */
export async function presignShareUrl(
  storage: StorageAdapter,
  share: ShareRecord,
  key: string,
  opts: { capSeconds: number; contentType?: string; disposition?: string }
): Promise<string | null> {
  const signedAt = new Date();
  const ttl = capUrlTtlSeconds(share, opts.capSeconds, signedAt);
  if (ttl === null) return null;
  const url = await storage.getPresignedUrl(key, ttl, opts.contentType, opts.disposition, signedAt);
  const deadline = presignedUrlDeadline(url);
  if (!deadline || deadline.getTime() > share.expiresAt.getTime()) return null;
  return url;
}

/**
 * Storage key of a share's file, or null when the stored path is not one the
 * share op would have accepted. The public routes build every key through
 * this, so a row that got in some other way can never be turned into a read
 * outside the drive it names.
 */
export function shareStorageKey(share: ShareRecord): string | null {
  try {
    assertPathInsideDrive(share.path);
  } catch {
    return null;
  }
  return getS3Key(share.orgId, share.driveId, share.path);
}

/**
 * Storage key of `rest` inside a site share's folder, or null when it is not a
 * path the share may serve. `rest` is the still-encoded part of the request
 * path after `/site/<token>/`: it is decoded exactly once here and checked
 * after the decode, so `%2e%2e` (decodes to `..`) is refused and `%252e%252e`
 * (decodes to the literal name `%2e%2e`) stays a plain file name.
 */
export function siteObjectKey(share: ShareRecord, rest: string): string | null {
  if (share.kind !== "site") return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return null;
  }
  try {
    assertPathInsideDrive(share.path);
    assertPathInsideDrive(decoded);
  } catch {
    return null;
  }
  const relative = decoded.replace(/^\/+/, "");
  return getS3Key(share.orgId, share.driveId, normalizePrefix(share.path) + relative);
}

/**
 * Audit trail: one `share_viewed` event per counted view. The viewer is
 * anonymous, so the event is attributed to the user who minted the link and
 * flagged `anonymous`. Best effort: a failure here must never block the view.
 */
export async function recordShareViewed(db: DB, share: ShareRecord): Promise<void> {
  await recordShareEvent(db, share, "share_viewed", { viewNumber: share.views });
}

/**
 * Audit trail: a password link took too many wrong guesses from all addresses
 * together and is locked for a while. One event per lockout, not per guess.
 */
export async function recordShareUnlockLocked(db: DB, share: ShareRecord): Promise<void> {
  await recordShareEvent(db, share, "share_unlock_locked", {});
}

async function recordShareEvent(db: DB, share: ShareRecord, type: string, extra: Record<string, unknown>): Promise<void> {
  try {
    await db.insert(schema.events)
      .values({
        id: crypto.randomUUID(),
        orgId: share.orgId,
        type,
        resourceType: "share",
        resourceId: share.id,
        actor: share.createdBy,
        target: null,
        status: "created",
        metadata: JSON.stringify({ anonymous: true, path: share.path, driveId: share.driveId, ...extra }),
        createdAt: new Date(),
      })
      .run();
  } catch (err) {
    console.warn(`${type} event not recorded:`, err);
  }
}

// --- share-create ---

export interface ShareCreateParams {
  path: string;
  /** Seconds; omitted = 24 hours; `null` = the link never expires. */
  expiresIn?: number | null;
  maxViews?: number;
  /** Viewers must enter it before the file opens. Stored as a bcrypt hash only. */
  password?: string;
  /** Generate a password and return it once in the response. */
  generatePassword?: boolean;
}

export interface ShareCreateResult {
  id: string;
  /** `site` when `path` is a folder: the link serves its files, `index.html` first. */
  kind: ShareKind;
  /**
   * Public link. Absolute when the server knows its own public address
   * (`AGENT_FS_PUBLIC_URL`, or derived from the request), otherwise the same
   * as `sharePath` and the client must resolve it against the API endpoint.
   */
  url: string;
  /**
   * `configured`: `url` is built on `AGENT_FS_PUBLIC_URL` and is the link to
   * hand out. `request`: it comes from the request's Host (or is relative),
   * so a client should build the link on the address it reached the API at.
   */
  urlSource: "configured" | "request";
  /** Host-relative link: `/share/<token>` for a file, `/site/<token>/` for a folder. */
  sharePath: string;
  path: string;
  /** Both `null` for a link that never expires. */
  expiresIn: number | null;
  expiresAt: string | null;
  /** `null` = unlimited; `1` = one-off. */
  maxViews: number | null;
  /** The link asks for a password before it opens. */
  protected: boolean;
  /** Only when `generatePassword` was set: the password, shown this once. */
  password?: string;
}

/** Crockford base32: no I, L, O or U, so a password reads aloud without 1/I or 0/O mixups. */
const PASSWORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 16 symbols (80 bits) as `XXXX-XXXX-XXXX-XXXX`. 32 divides 256, so `& 31` is unbiased. */
export function generateSharePassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const chars = Array.from(bytes, (b) => PASSWORD_ALPHABET[b & 31]).join("");
  return chars.match(/.{4}/g)!.join("-");
}

/** bcrypt, cost 10. Bun pre-hashes input past bcrypt's 72-byte limit, so long passwords keep every byte. */
export function hashSharePassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "bcrypt", cost: 10 });
}

/** Constant-time check against the stored hash. A corrupt hash is a mismatch, never a throw. */
export async function verifySharePassword(password: string, hash: string): Promise<boolean> {
  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false;
  }
}

export async function shareCreate(
  ctx: OpContext,
  params: ShareCreateParams
): Promise<ShareCreateResult> {
  const normalizedPath = normalizePath(params.path);
  // Before storage is touched and before anything is stored: a public link must
  // not be able to name a file outside the drive the caller is authorized for.
  assertPathInsideDrive(normalizedPath);
  // Under the lock that rm and mv hold, so the file cannot go away between the
  // check that it exists and the insert of its link.
  return withPathLock(ctx.driveId, [normalizedPath], () => createShare(ctx, params, normalizedPath));
}

async function createShare(
  ctx: OpContext,
  params: ShareCreateParams,
  normalizedPath: string
): Promise<ShareCreateResult> {
  // Only mint links for files or folders that exist right now.
  const pathKind = await resolvePathKind(ctx, normalizedPath);
  if (!pathKind) {
    throw new NotFoundError(`File or folder not found: ${normalizedPath}`, { path: normalizedPath });
  }
  const kind: ShareKind = pathKind === "directory" ? "site" : "file";
  if (kind === "site" && params.maxViews !== undefined) {
    // One page load fetches many files, so a view count has no clear meaning.
    throw new ValidationError("maxViews is not supported when sharing a folder", {
      field: "maxViews",
      suggestion: "Leave out maxViews; use expiresIn and share-revoke to limit a site link",
    });
  }
  const wantsPassword = params.password !== undefined || params.generatePassword === true;
  if (params.password !== undefined && params.generatePassword) {
    throw new ValidationError("Pass either password or generatePassword, not both", {
      field: "password",
      suggestion: "Use generatePassword to get a strong password back, or password to set your own",
    });
  }
  if (kind === "site" && wantsPassword) {
    // A site's pages run in an opaque-origin sandbox, so their fetch() calls
    // would not carry the session cookie the password unlocks.
    throw new ValidationError("Password protection is not supported when sharing a folder yet", {
      field: "password",
      suggestion: "Share a single file with a password, or share the folder without one",
    });
  }
  const password = params.generatePassword ? generateSharePassword() : params.password;
  const passwordHash = password === undefined ? null : await hashSharePassword(password);

  // `null` is a choice (never expires); only an omitted value takes the default.
  const neverExpires = params.expiresIn === null;
  const expiresIn = neverExpires ? null : params.expiresIn ?? SHARE_DEFAULT_TTL_SECONDS;
  const token = generateShareToken();
  const now = new Date();
  // Stored at second precision, so build the response from the same value.
  const expiresAt = expiresIn === null
    ? SHARE_NEVER_EXPIRES_AT
    : new Date(Math.floor(now.getTime() / 1000) * 1000 + expiresIn * 1000);
  const id = crypto.randomUUID();

  // Org, drive and path are pinned here and never re-resolved from the request
  // when the link is opened.
  await ctx.db
    .insert(schema.shares)
    .values({
      id,
      orgId: ctx.orgId,
      driveId: ctx.driveId,
      path: normalizedPath,
      kind,
      tokenHash: hashShareToken(token),
      expiresAt,
      neverExpires,
      maxViews: params.maxViews ?? null,
      views: 0,
      createdBy: ctx.userId,
      createdAt: now,
      passwordHash,
    })
    .run();

  const sharePath = kind === "site" ? `/site/${token}/` : `/share/${token}`;
  return {
    id,
    kind,
    url: ctx.apiUrl ? `${ctx.apiUrl.replace(/\/+$/, "")}${sharePath}` : sharePath,
    urlSource: ctx.apiUrl && ctx.apiUrlSource === "configured" ? "configured" : "request",
    sharePath,
    path: normalizedPath,
    expiresIn,
    expiresAt: neverExpires ? null : expiresAt.toISOString(),
    maxViews: params.maxViews ?? null,
    protected: passwordHash !== null,
    ...(params.generatePassword && { password }),
  };
}

// --- End of a file's links with the file ---

/**
 * Revoke every link to the file at `path`. rm and mv call it under the path
 * lock, before the object goes away: a link is for one file, so a file that is
 * later stored at the same path starts without links. If the storage delete
 * then fails, the file stays and its links have to be made again. Folder links
 * stay: they publish whatever the folder holds.
 */
export async function endFileShares(ctx: OpContext, path: string): Promise<void> {
  await ctx.db
    .update(schema.shares)
    .set({ revokedAt: new Date(), revokedBy: ctx.userId })
    .where(
      and(
        eq(schema.shares.driveId, ctx.driveId),
        eq(schema.shares.path, path),
        eq(schema.shares.kind, "file"),
        isNull(schema.shares.revokedAt)
      )
    )
    .run();
}

/**
 * Releases before {@link endFileShares} left the links of a deleted or moved
 * file active. Run at startup: revokes those whose path holds no file now.
 * Idempotent, and a link that opens a file today is left alone.
 */
export async function endSharesOfDeletedFiles(db: DB): Promise<number> {
  const { files, shares } = schema;
  const ended = await db
    .update(shares)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(shares.kind, "file"),
        isNull(shares.revokedAt),
        exists(
          db
            .select({ one: sql`1` })
            .from(files)
            .where(and(eq(files.driveId, shares.driveId), eq(files.path, shares.path), eq(files.isDeleted, true)))
        )
      )
    )
    .returning({ id: shares.id });
  return ended.length;
}

// --- share-revoke ---

export interface ShareRevokeParams {
  id?: string;
  token?: string;
  path?: string;
}

export interface ShareRevokeResult {
  revoked: number;
  ids: string[];
}

export async function shareRevoke(
  ctx: OpContext,
  params: ShareRevokeParams
): Promise<ShareRevokeResult> {
  const given = [params.id, params.token, params.path].filter((v) => v !== undefined);
  if (given.length !== 1) {
    throw new ValidationError("Provide exactly one of: id, token (or the share URL), path", {
      suggestion: "Use the id or url returned by share-create, or a file or folder path to revoke all of its links",
    });
  }

  let rows: Array<typeof schema.shares.$inferSelect>;
  if (params.id !== undefined) {
    rows = await ctx.db.select().from(schema.shares)
      .where(and(eq(schema.shares.id, params.id), eq(schema.shares.driveId, ctx.driveId)))
      .all();
  } else if (params.token !== undefined) {
    const token = extractShareToken(params.token);
    if (!token) {
      throw new ValidationError("Not a valid share token or share URL", { field: "token" });
    }
    rows = await ctx.db.select().from(schema.shares)
      .where(and(eq(schema.shares.tokenHash, hashShareToken(token)), eq(schema.shares.driveId, ctx.driveId)))
      .all();
  } else {
    // Same normalization as share-create for files and folders alike, so
    // `site/` and `site` both name the folder share stored as `/site`.
    rows = await ctx.db.select().from(schema.shares)
      .where(and(eq(schema.shares.path, normalizePath(params.path!)), eq(schema.shares.driveId, ctx.driveId)))
      .all();
  }

  // A share of another drive is indistinguishable from one that does not exist.
  if (rows.length === 0) {
    throw new NotFoundError("Share link not found");
  }

  // The creator can always revoke their own links; drive and org admins can
  // revoke any link in the drive.
  const isAdmin =
    await getUserDriveRole(ctx.db, ctx.userId, ctx.driveId) === "admin" ||
    await getUserOrgRole(ctx.db, ctx.userId, ctx.orgId) === "admin";
  const allowed = rows.filter((r) => isAdmin || r.createdBy === ctx.userId);
  if (allowed.length === 0) {
    throw new PermissionDeniedError(
      "Only the person who created a share link, or a drive admin, can revoke it",
      { suggestion: "Ask the link's creator or a drive admin to revoke it" }
    );
  }

  const ids: string[] = [];
  const now = new Date();
  for (const row of allowed) {
    if (row.revokedAt) continue;
    // Re-check `revoked_at IS NULL` so a concurrent revoke is not counted twice.
    const updated = await ctx.db
      .update(schema.shares)
      .set({ revokedAt: now, revokedBy: ctx.userId })
      .where(and(eq(schema.shares.id, row.id), isNull(schema.shares.revokedAt)))
      .returning({ id: schema.shares.id })
      .get();
    if (updated) ids.push(updated.id);
  }

  return { revoked: ids.length, ids };
}
