import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import {
  authorizeShareBytes,
  findShareByToken,
  getShareState,
  openShareView,
  presignShareUrl,
  recordShareUnlockLocked,
  recordShareViewed,
  shareStorageKey,
  unlockShare,
  verifySharePassword,
} from "@/core";
import type { DB, StorageAdapter, ShareByteAccess, ShareRecord } from "@/core";
import { decodeIndexableText, encodeRFC5987ValueChars, withUtf8Charset } from "@/core/ops/mime.js";
import { cancelBody, readSmallFile } from "../http-range.js";
import { clientIp, ipRateLimitMiddleware } from "../middleware/ip-rate-limit.js";
import { resolveApiUrl } from "../public-url.js";
import { UnlockLimiter } from "../share/unlock-limit.js";
import {
  buildCsp,
  classifyShareFile,
  grantQuery,
  HTML_RAW_CSP,
  isEmbeddable,
  isLinkPreviewBot,
  isMarkdownSafeToRender,
  pageScripts,
  PASSWORD_PAGE_CSP,
  renderExpiredPage,
  renderPasswordPage,
  renderPreviewBotPage,
  renderSharePage,
  renderUnavailablePage,
  SHARE_HTML_MAX_BYTES,
  shareContentType,
  shareSecurityHeaders,
} from "../share/render.js";
import type { ShareBody, ShareFileType } from "../share/render.js";
import { renderMarkdownDocument } from "../share/markdown.js";

/** Largest text/markdown file rendered into the page; bigger ones are download-only. */
const MAX_PREVIEW_BYTES = 1024 * 1024;
const isTextPreview = ({ kind }: ShareFileType) => kind === "markdown" || kind === "text" || kind === "sniff";
/** Longest a /raw or /download redirect's presigned URL lives. */
const DOWNLOAD_URL_TTL_SECONDS = 300;

function isNotFound(err: any): boolean {
  return err?.name === "NotFound" || err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404;
}

function html(status: number, body: string, csp: string = buildCsp(null)): Response {
  return new Response(body, {
    status,
    headers: shareSecurityHeaders({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
    }),
  });
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: shareSecurityHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
  });
}

function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  return `${kind}; filename*=UTF-8''${encodeRFC5987ValueChars(filename)}`;
}

/**
 * Session of an unlocked password link: a view grant (see `unlockShare`).
 * Scoped by Path to this one link, so one name serves every share.
 */
const SESSION_COOKIE = "afs_share_session";

function filenameOf(share: ShareRecord): string {
  return share.path.split("/").pop() || "download";
}

/**
 * Public share links: `GET /share/:token` (HTML preview) plus the byte routes
 * `/raw` (inline embed) and `/download` (attachment). Registered before
 * `authMiddleware`: the token is the only credential. The org, drive and path
 * come from the stored share, never from the request.
 *
 * Invalid, expired, revoked and used-up links all render the same "expired"
 * page. The status differs (404 unknown, 410 known) but a token is 256 random
 * bits, so only someone who already holds a real token can tell them apart.
 */
export function shareRoutes(
  db: DB,
  s3: StorageAdapter,
  opts: { requestsPerMinute: number; unlockLimiter?: UnlockLimiter }
) {
  const router = new Hono();
  const unlockLimiter = opts.unlockLimiter ?? new UnlockLimiter();

  // Registered first so it wraps everything below, including the 429 the rate
  // limiter answers with and the response `onError` builds. Whatever headers a
  // response lacks are filled in, so no share response can leave without the
  // baseline (CSP included), whichever code path produced it.
  router.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(shareSecurityHeaders())) {
      if (!c.res.headers.has(name)) c.res.headers.set(name, value);
    }
  });

  if (opts.requestsPerMinute > 0) {
    router.use("*", ipRateLimitMiddleware(opts.requestsPerMinute));
  }

  router.onError((err) => {
    // Never echo internal errors (bucket names, endpoints) on a public route.
    console.error(`share route error: ${err instanceof Error ? err.message : String(err)}`);
    return plain(500, "Something went wrong");
  });

  const expired = (share: ShareRecord | null) => html(share ? 410 : 404, renderExpiredPage());

  // --- HTML page ---

  router.get("/:token", async (c) => {
    const token = c.req.param("token");
    const share = await findShareByToken(db, token);
    if (!share) return expired(null);

    // A password link's session outlives the last view: that view was its own.
    const session = share.passwordHash !== null && (await authorizeBytes(c)).ok;
    const state = getShareState(share, new Date());
    if (state !== "active" && !(state === "exhausted" && session)) return expired(share);

    // A shared folder is a site, served by its own route. No view is counted.
    // share-create refuses a password on a folder; never serve one unprotected.
    if (share.kind === "site") {
      return share.passwordHash ? plain(403, "This link cannot be opened") : redirect(`/site/${token}/`);
    }

    // HEAD probes and link-preview crawlers must not spend a view. The bot
    // page carries no file details, so it is safe for a password link too.
    if (c.req.raw.method === "HEAD") return html(200, "");
    if (isLinkPreviewBot(c.req.header("user-agent"))) return html(200, renderPreviewBotPage());

    if (share.passwordHash && !session) return html(401, renderPasswordPage({ token }), PASSWORD_PAGE_CSP);

    const key = shareStorageKey(share);
    if (!key) return html(404, renderUnavailablePage());
    const filename = filenameOf(share);
    const type = classifyShareFile(share.path);

    // The page of a small text file needs its bytes, so read those at once: they
    // tell the size too, and are held back until the checks below have passed.
    let size: number;
    let bytes: Uint8Array | null = null;
    try {
      if (isTextPreview(type)) {
        bytes = await readSmallFile(db, s3, { driveId: share.driveId, path: share.path, key }, MAX_PREVIEW_BYTES);
      }
      size = bytes ? bytes.length : (await s3.headObject(key)).size;
    } catch (err: any) {
      if (isNotFound(err)) return html(404, renderUnavailablePage());
      throw err;
    }

    // Spend the view, against the clock as it is after the storage round trip.
    // The guards are re-checked atomically inside the UPDATE, so this is what
    // decides a race for the last view, and what refuses a link that expired
    // while we waited on storage. A view-limited link also gets the grant this
    // page needs for its byte fetches.
    let spent = share;
    let grant: string | null = null;
    if (!session) {
      const opened = await openShareView(db, token, new Date());
      if (!opened) return expired(share);
      spent = opened.share;
      grant = opened.grant?.token ?? null;
      await recordShareViewed(db, spent);
    }
    // else: the view was counted at unlock, and the session cookie authorizes /raw and /download.

    const viewsLeft = spent.maxViews === null ? null : Math.max(0, spent.maxViews - spent.views);

    let body: ShareBody;
    let embedSource: string | null = null;
    try {
      const built = await buildBody({ s3, key, share: spent, type, size, bytes, token, grant });
      // No time left to issue an embed URL for: the link is over.
      if (!built) return expired(spent);
      body = built.body;
      embedSource = built.embedSource;
    } catch (err: any) {
      if (isNotFound(err)) return html(404, renderUnavailablePage());
      throw err;
    }

    // Last look before anything is released: building the page waited on
    // storage again, and the link may have been revoked or run out meanwhile.
    const releasedAt = new Date();
    const live = await findShareByToken(db, token);
    if (!live || live.revokedAt || live.expiresAt.getTime() <= releasedAt.getTime()) return expired(live);

    return html(
      200,
      renderSharePage({
        token,
        filename,
        size,
        mime: type.mime,
        expiresAt: spent.neverExpires ? null : spent.expiresAt,
        now: releasedAt,
        viewsLeft,
        grant,
        body,
      }),
      buildCsp(embedSource, pageScripts(body))
    );
  });

  // --- Byte routes: /raw (inline embed) and /download (attachment) ---
  //
  // A view-limited link never serves bytes on its token alone: the request must
  // carry the grant that was issued with a counted page view (`?g=`). Time and
  // revocation are re-read at every step below, never carried over an await.

  // A password link's session cookie stands in for `?g=`.
  const authorizeBytes = (c: Context) =>
    authorizeShareBytes(db, c.req.param("token")!, c.req.query("g") || getCookie(c, SESSION_COOKIE), new Date());

  // --- Password unlock ---
  //
  // Form POST only: a password in the URL would travel next to the link. The
  // lockout is booked before bcrypt runs, so a flood of guesses costs no CPU.

  router.post(
    "/:token/unlock",
    bodyLimit({ maxSize: 1024, onError: () => plain(413, "Request too large") }),
    async (c) => {
      const token = c.req.param("token");
      const share = await findShareByToken(db, token);
      if (!share) return expired(null);
      if (!share.passwordHash || share.kind !== "file") return seeOther(`/share/${token}`);
      if (getShareState(share, new Date()) !== "active") return expired(share);

      const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      const password = typeof form.password === "string" ? form.password : "";

      const ip = clientIp(c);
      const attempt = unlockLimiter.begin(share.id, ip);
      if (attempt.locked) {
        const minutes = Math.ceil(attempt.retryAfterSeconds / 60);
        const error = `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
        const res = html(429, renderPasswordPage({ token, error }), PASSWORD_PAGE_CSP);
        res.headers.set("Retry-After", String(attempt.retryAfterSeconds));
        return res;
      }
      if (attempt.tripped) await recordShareUnlockLocked(db, share);

      if (!(await verifySharePassword(password, share.passwordHash))) {
        return html(401, renderPasswordPage({ token, error: "Wrong password." }), PASSWORD_PAGE_CSP);
      }
      unlockLimiter.succeed(share.id, ip);

      const now = new Date();
      const opened = await unlockShare(db, token, now);
      if (!opened?.grant) return expired(share);
      await recordShareViewed(db, opened.share);

      const maxAge = Math.max(1, Math.floor((opened.grant.expiresAt.getTime() - now.getTime()) / 1000));
      const secure = resolveApiUrl(c)?.startsWith("https://") ? "; Secure" : "";
      // See-other after POST, so a refresh does not resubmit the password.
      const res = seeOther(`/share/${token}`);
      res.headers.set(
        "Set-Cookie",
        `${SESSION_COOKIE}=${opened.grant.token}; Max-Age=${maxAge}; Path=/share/${token}; HttpOnly; SameSite=Lax${secure}`
      );
      return res;
    }
  );

  // --- Inline bytes for the page's embed ---

  router.get("/:token/raw", async (c) => {
    const access = await authorizeBytes(c);
    if (!access.ok) return deniedBytes(access);
    const share = access.share;
    if (share.kind === "site") return plain(404, "Not found");

    const type = classifyShareFile(share.path);
    // Only types the page embeds. Everything else, including SVG, is
    // reachable through /download only.
    if (!isEmbeddable(type) && type.kind !== "html") return plain(404, "Not found");

    const key = shareStorageKey(share);
    if (!key) return plain(404, "This file is no longer available");
    const filename = filenameOf(share);

    if (type.kind === "html") {
      // Always proxied, never presigned: storage cannot send the sandbox CSP
      // that gives the page an opaque origin. Refuse an oversized page from
      // its size alone, before reading a byte of it.
      let bytes: Uint8Array | null;
      try {
        bytes = await readSmallFile(db, s3, { driveId: share.driveId, path: share.path, key }, SHARE_HTML_MAX_BYTES);
        if (!bytes && (await s3.headObject(key)).size > SHARE_HTML_MAX_BYTES) return htmlTooLarge();
      } catch (err: any) {
        if (isNotFound(err)) return plain(404, "This file is no longer available");
        throw err;
      }
      return streamObject(s3, key, withUtf8Charset("text/html"), contentDisposition("inline", filename), {
        embed: { csp: HTML_RAW_CSP },
        bytes,
        maxBytes: SHARE_HTML_MAX_BYTES,
        stillAllowed: async () => (await authorizeBytes(c)).ok,
      });
    }

    if (s3.capabilities.presignedUrls) {
      const url = await presignShareUrl(s3, share, key, {
        capSeconds: DOWNLOAD_URL_TTL_SECONDS,
        contentType: type.mime,
        disposition: contentDisposition("inline", filename),
      });
      // Signing took time: authorize again before any redirect is released.
      const again = await authorizeBytes(c);
      if (!again.ok) return deniedBytes(again);
      if (url === null) return plain(410, "This link has expired");
      return redirect(url);
    }
    return streamObject(s3, key, shareContentType(type), contentDisposition("inline", filename), {
      embed: { pdf: type.kind === "pdf" },
      stillAllowed: async () => (await authorizeBytes(c)).ok,
    });
  });

  // --- Download (attachment) ---

  router.get("/:token/download", async (c) => {
    const access = await authorizeBytes(c);
    if (!access.ok) return deniedBytes(access);
    const share = access.share;
    if (share.kind === "site") return plain(404, "Not found");

    const type = classifyShareFile(share.path);
    const key = shareStorageKey(share);
    if (!key) return plain(404, "This file is no longer available");
    const filename = filenameOf(share);
    const disposition = contentDisposition("attachment", filename);

    try {
      if (s3.capabilities.presignedUrls) {
        await s3.headObject(key);
        // Storage took its time: authorize again, and size the URL from now.
        const again = await authorizeBytes(c);
        if (!again.ok) return deniedBytes(again);
        const url = await presignShareUrl(s3, again.share, key, {
          capSeconds: DOWNLOAD_URL_TTL_SECONDS,
          contentType: shareContentType(type),
          disposition,
        });
        // And so did signing: nothing is released on the strength of the check above.
        const last = await authorizeBytes(c);
        if (!last.ok) return deniedBytes(last);
        if (url === null) return plain(410, "This link has expired");
        return redirect(url);
      }
      return await streamObject(s3, key, shareContentType(type), disposition, {
        stillAllowed: async () => (await authorizeBytes(c)).ok,
      });
    } catch (err: any) {
      if (isNotFound(err)) return plain(404, "This file is no longer available");
      throw err;
    }
  });

  router.all("*", () => plain(404, "Not found"));

  return router;
}

function htmlTooLarge(): Response {
  return plain(
    413,
    `This page is larger than ${SHARE_HTML_MAX_BYTES / 1024 / 1024} MB and cannot be rendered from a share link`
  );
}

function seeOther(location: string): Response {
  return new Response(null, { status: 303, headers: shareSecurityHeaders({ Location: location }) });
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: shareSecurityHeaders({ Location: location }),
  });
}

/**
 * Why the byte routes said no. 404 unknown, 410 over (revoked, expired, used
 * up), 403 a live view-limited link asked for bytes without a view's grant.
 */
function deniedBytes(access: Extract<ShareByteAccess, { ok: false }>): Response {
  if (access.reason === "not_found") return plain(404, "This link has expired");
  if (access.reason === "grant_required") return plain(403, "Open the share link to view or download this file");
  return plain(410, "This link has expired");
}

/**
 * Stream the object through the server (backends without presigned URLs, and
 * HTML pages on every backend). `embed` is set for the inline /raw route: the
 * share page frames PDFs and HTML itself, so it needs `SAMEORIGIN` rather than
 * the blanket `DENY`. Chrome refuses to show a PDF whose own response carries
 * a restrictive CSP, so a PDF gets only `frame-ancestors`; an HTML page gets
 * the `csp` it is given (a sandbox); every other type is locked down completely.
 *
 * `stillAllowed` is asked once storage has answered, right before the first byte
 * is released: storage takes time, and a link revoked or expired in the
 * meantime must not hand the bytes over.
 */
async function streamObject(
  s3: StorageAdapter,
  key: string,
  contentType: string,
  disposition: string,
  opts: {
    embed?: { pdf?: boolean; csp?: string };
    /** The object, when the caller already read it. */
    bytes?: Uint8Array | null;
    maxBytes?: number;
    stillAllowed: () => Promise<boolean>;
  }
): Promise<Response> {
  const { embed } = opts;
  try {
    const bytes = opts.bytes ?? (opts.maxBytes === undefined ? null : (await s3.getObject(key)).body);
    // The object may have grown since its size was checked.
    if (bytes && opts.maxBytes !== undefined && bytes.length > opts.maxBytes) return htmlTooLarge();
    const { body, size } = bytes ? { body: bytes, size: bytes.length } : await s3.getObjectStream(key);
    if (!(await opts.stillAllowed())) {
      await cancelBody(body);
      return plain(410, "This link has expired");
    }
    const csp = !embed
      ? "default-src 'none'; sandbox"
      : embed.csp
        ? embed.csp
        : embed.pdf
          ? "frame-ancestors 'self'"
          : "default-src 'none'; frame-ancestors 'self'; sandbox";
    return new Response(body as BodyInit, {
      status: 200,
      headers: shareSecurityHeaders({
        "Content-Type": contentType,
        ...(size !== undefined && { "Content-Length": String(size) }),
        "Content-Disposition": disposition,
        "Content-Security-Policy": csp,
        "Cross-Origin-Resource-Policy": "same-origin",
        ...(embed && { "X-Frame-Options": "SAMEORIGIN" }),
      }),
    });
  } catch (err: any) {
    if (isNotFound(err)) return plain(404, "This file is no longer available");
    throw err;
  }
}

async function buildBody(args: {
  s3: StorageAdapter;
  key: string;
  share: ShareRecord;
  type: ShareFileType;
  size: number;
  /** The file, when the caller already read it. */
  bytes: Uint8Array | null;
  token: string;
  grant: string | null;
}): Promise<{ body: ShareBody; embedSource: string | null } | null> {
  const { s3, key, share, type, size, token, grant } = args;

  if (type.downloadOnly) {
    return {
      body: { kind: "none", reason: "This file type is not previewed for safety. Use Download to get it." },
      embedSource: null,
    };
  }

  if (type.kind === "html") {
    if (size > SHARE_HTML_MAX_BYTES) {
      return {
        body: { kind: "none", reason: "This page is too large to render here. Use Download to get it." },
        embedSource: null,
      };
    }
    // Framed from /raw on this host, which adds the sandbox CSP.
    return { body: { kind: "embed", tag: "html", src: `/share/${token}/raw${grantQuery(grant)}` }, embedSource: "'self'" };
  }

  if (isEmbeddable(type)) {
    const tag = type.kind === "pdf" ? "iframe" : type.kind === "image" ? "img" : type.kind === "audio" ? "audio" : "video";
    // Always /raw, which re-authorizes every fetch, so a revoke stops the embed:
    // a presigned URL in the page would stay valid in storage after it.
    const embed: ShareBody = { kind: "embed", tag, src: `/share/${token}/raw${grantQuery(grant)}` };
    if (s3.capabilities.presignedUrls) {
      // /raw redirects to storage, so the CSP must allow that origin too. This
      // URL is signed only to learn it, and is never released.
      const url = await presignShareUrl(s3, share, key, { capSeconds: DOWNLOAD_URL_TTL_SECONDS });
      if (url === null) return null;
      return { body: embed, embedSource: `'self' ${new URL(url).origin}` };
    }
    return { body: embed, embedSource: "'self'" };
  }

  if (isTextPreview(type)) {
    if (size > MAX_PREVIEW_BYTES) {
      return {
        body: { kind: "none", reason: "This file is too large to preview. Use Download to get it." },
        embedSource: null,
      };
    }
    const bytes = args.bytes ?? (await s3.getObject(key)).body;
    let text: string | null;
    if (type.kind === "sniff") {
      text = decodeIndexableText(bytes, "application/octet-stream");
    } else {
      // Lenient decode: a preview with a replacement character beats no preview.
      text = new TextDecoder("utf-8").decode(bytes);
    }
    if (text === null) {
      return {
        body: { kind: "none", reason: "This file type can't be previewed here. Use Download to get it." },
        embedSource: null,
      };
    }
    if (type.kind === "markdown" && isMarkdownSafeToRender(text)) {
      return { body: { kind: "markdown", doc: renderMarkdownDocument(text), source: text }, embedSource: null };
    }
    return { body: { kind: "text", text }, embedSource: null };
  }

  return {
    body: { kind: "none", reason: "This file type can't be previewed here. Use Download to get it." },
    embedSource: null,
  };
}
