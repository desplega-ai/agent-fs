import { Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { VERSION, getConfig, DEFAULT_MAX_UPLOAD_BYTES, DEFAULT_MAX_REQUEST_BYTES, PresenceRegistry, isOtelEnabled, parseSource, SOURCE_HEADER, StorageUnavailableError } from "@/core";
import type { DB, StorageAdapter, EmbeddingProvider } from "@/core";
import { createMcpServerFactory } from "@/mcp/server.js";
import type { AppEnv } from "./types.js";
import { authMiddleware } from "./middleware/auth.js";
import { handleError } from "./middleware/error.js";
import { rateLimitMiddleware } from "./middleware/rate-limit.js";
import { ipRateLimitMiddleware } from "./middleware/ip-rate-limit.js";
import { normalizePublicUrl, resolveApiUrl } from "./public-url.js";
import { requestLogMiddleware } from "./middleware/request-log.js";
import { traceAuthenticated, traceRequest } from "./middleware/tracing.js";
import { authRoutes } from "./routes/auth.js";
import { opsRoutes } from "./routes/ops.js";
import { orgRoutes, publicOrgRoutes } from "./routes/orgs.js";
import { inviteRoutes, publicInviteRoutes } from "./routes/invites.js";
import { docsRoutes } from "./routes/docs.js";
import { fileRoutes } from "./routes/files.js";
import { presenceRoutes } from "./routes/presence.js";
import { eventRoutes } from "./routes/events.js";
import { shareRoutes } from "./routes/share.js";
import { siteRoutes } from "./routes/site.js";
import { SERVER_FEATURES } from "./features.js";

const READY_CACHE_MS = 5_000;
const READY_TIMEOUT_MS = 3_000;
const readyCache = new WeakMap<StorageAdapter, { at: number; ok: Promise<boolean> }>();

/** Probe storage with a HEAD of a key that need not exist; cached so probes cost one call per 5 s. */
function storageReachable(s3: StorageAdapter): Promise<boolean> {
  const cached = readyCache.get(s3);
  if (cached && Date.now() - cached.at < READY_CACHE_MS) return cached.ok;
  const probe = s3.headObject("_afs-ready").then(
    () => true,
    (err) => !(err instanceof StorageUnavailableError),
  );
  const ok = Promise.race([probe, Bun.sleep(READY_TIMEOUT_MS).then(() => false)]);
  readyCache.set(s3, { at: Date.now(), ok });
  return ok;
}

export function createApp(db: DB, s3: StorageAdapter, embeddingProvider: EmbeddingProvider | null = null) {
  const app = new Hono<AppEnv>();
  const config = getConfig();
  // Validated once, so share links and their `urlSource` come from one snapshot.
  const publicUrl = normalizePublicUrl(config.server?.publicUrl);
  const presence = new PresenceRegistry();

  const maxUploadBytes = config.server.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;

  // CORS — configurable origins. /site sets its own CORS headers (pages run in
  // an opaque origin, so they need `*` whatever this list says).
  const origins = config.server?.cors?.origins ?? ["*"];
  const corsMiddleware = origins.length === 1 && origins[0] === "*" ? cors() : cors({ origin: origins });
  app.use("*", (c, next) => (isSitePath(c.req.path) ? next() : corsMiddleware(c, next)));

  // initOtel() runs before createApp(), so without telemetry this costs nothing.
  const traced = isOtelEnabled();
  if (traced) app.use("*", traceRequest);
  app.use("*", requestLogMiddleware());
  // Hono answers HEAD with the GET handler and drops the body: end the storage read behind it.
  app.use("*", async (c, next) => {
    await next();
    if (c.req.method === "HEAD") await c.res.body?.cancel();
  });
  app.use("*", (c, next) => {
    // Only raw PUTs need the configurable cap; other routes keep the default.
    const isRawUpload = c.req.method === "PUT"
      && /^\/orgs\/[^/]+\/drives\/[^/]+\/files\/.+\/raw$/.test(c.req.path);
    const maxSize = isRawUpload ? maxUploadBytes : DEFAULT_MAX_REQUEST_BYTES;
    return bodyLimit({
      maxSize,
      onError: (c) => c.json({
        error: "VALIDATION_ERROR",
        message: `Request body exceeds the ${maxSize / 1024 / 1024}MB limit`,
      }, 413),
    })(c, next);
  });

  // Public share links: the token is the only credential, so this mounts before
  // authMiddleware and brings its own per-IP rate limit.
  app.route("/share", shareRoutes(db, s3, {
    requestsPerMinute: config.server?.shareRateLimit?.requestsPerMinute ?? 120,
  }));

  // Public site shares (a shared folder served at /site/<token>/): same idea,
  // with a higher limit because one page load fetches many files.
  app.route("/site", siteRoutes(db, s3, {
    requestsPerMinute: config.server?.siteRateLimit?.requestsPerMinute ?? 600,
  }));

  // Invite accept links: the preview is public, accept needs a signed-in
  // caller (see routes/invites.ts). Tokens carry 256 bits, so the limit only
  // keeps one address from hammering the database.
  app.route("/invites", publicInviteRoutes(db, { requestsPerMinute: 120 }));

  // Where a key-less browser on an org deep link can sign in. Answers only
  // `{ swarmUrl }`; per-IP limit like the invite preview.
  app.route("/orgs", publicOrgRoutes(db, { requestsPerMinute: 120 }));

  // Registration is anonymous, so its limit is per client address: the
  // general limiter below keys on headers the caller writes.
  const registerRpm = config.server?.registerRateLimit?.requestsPerMinute ?? 120;
  if (registerRpm > 0) app.use("/auth/register", ipRateLimitMiddleware(registerRpm));

  app.use("*", authMiddleware(db));
  if (traced) app.use("*", traceAuthenticated);

  // Rate limiting (default 3000 rpm per API key, override via AGENT_FS_RATE_LIMIT) — skip /health
  const rpm = config.server?.rateLimit?.requestsPerMinute ?? 3000;
  if (rpm > 0) {
    const generalLimiter = rateLimitMiddleware(rpm);
    app.use("/orgs/*", (c, next) => isPresencePath(c.req.path) ? next() : generalLimiter(c, next));
    app.use("/auth/*", rateLimitMiddleware(rpm));
    app.use("/mcp", rateLimitMiddleware(rpm));
  }

  const presenceRpm = config.server?.presenceRateLimit?.requestsPerMinute ?? 1200;
  if (presenceRpm > 0) {
    const presenceLimiter = rateLimitMiddleware(presenceRpm);
    app.use("/orgs/*", (c, next) => isPresencePath(c.req.path) ? presenceLimiter(c, next) : next());
  }

  // Error handler
  app.onError((err, c) => handleError(err, c));

  // Health check
  // `features` lets clients (the live UI) detect newer capabilities without
  // probing: an older server simply omits the field.
  app.get("/health", (c) => c.json({ ok: true, version: VERSION, maxUploadBytes, features: [...SERVER_FEATURES] }));

  // Readiness: /health only says the process is up. This also says storage
  // answers, so a probe or load balancer can stop routing while it is down.
  app.get("/ready", async (c) => {
    const storage = await storageReachable(s3);
    return c.json({ ok: storage, storage: storage ? "ok" : "unavailable" }, storage ? 200 : 503);
  });

  // MCP endpoint — per-request stateless transport and server
  const createMcpServer = createMcpServerFactory({
    db,
    s3,
    embeddingProvider,
    appUrl: config.appUrl,
    apiUrlSource: publicUrl ? "configured" : "request",
  });
  app.all("/mcp", async (c) => {
    const user = c.get("user");

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });

    await createMcpServer().connect(transport);

    return transport.handleRequest(c.req.raw, {
      authInfo: {
        token: c.req.header("Authorization")?.slice(7) ?? "",
        clientId: user.id,
        scopes: [],
        extra: {
          user: { id: user.id, email: user.email },
          apiUrl: resolveApiUrl(c, publicUrl),
          source: parseSource(c.req.header(SOURCE_HEADER)),
        },
      },
    });
  });

  // Routes
  app.route("/auth", authRoutes(db));
  app.route("/orgs", orgRoutes(db, config.appUrl));
  app.route("/invites", inviteRoutes(db));
  app.route("/orgs", opsRoutes(db, s3, embeddingProvider, config.appUrl, publicUrl));
  app.route("/docs", docsRoutes());
  app.route("/orgs", fileRoutes(db, s3, embeddingProvider, config.appUrl));
  app.route("/orgs", eventRoutes(db, undefined, presence));

  app.route("/orgs", presenceRoutes(db, presence));

  return app;
}

function isSitePath(path: string): boolean {
  return path === "/site" || path.startsWith("/site/");
}

function isPresencePath(path: string): boolean {
  return /^\/orgs\/[^/]+\/drives\/[^/]+\/presence(?:\/[^/]+)?$/.test(path);
}
