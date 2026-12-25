import type { Context, MiddlewareHandler, Next } from "hono";
import { matchedRoutes } from "hono/route";
import { withSpan } from "@/core";
import type { AppEnv } from "../types.js";
import { redactShareToken } from "./request-log.js";

// One SERVER span per request, in two steps, because a caller may continue its own
// trace only once it is authenticated: `traceRequest` runs first and notes the time,
// `traceAuthenticated` runs after authMiddleware and opens the span from that time.

/** Probes, presence heartbeats and the open-ended event stream would drown the rest. */
const UNTRACED = /^\/(?:health|ready|orgs\/[^/]+\/drives\/[^/]+\/(?:presence(?:\/[^/]+)?|events))$/;
/** Served without an API key, so the caller's trace headers are ignored. */
const PUBLIC = /^\/(?:(?:share|site|invites)(?:\/|$)|orgs\/[^/]+\/public$)/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export const traceRequest: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (UNTRACED.test(c.req.path)) return next();
  c.set("traceStart", performance.now());
  if (PUBLIC.test(c.req.path)) return serverSpan(c, next, null);
  await next();
  // Still unset: something before traceAuthenticated answered (401, 403, 413, 429).
  if (c.get("traceStart") !== undefined) await serverSpan(c, async () => {}, null);
};

export const traceAuthenticated: MiddlewareHandler<AppEnv> = (c, next) =>
  c.get("traceStart") === undefined
    ? next()
    // authMiddleware lets /auth/register through without a user.
    : serverSpan(c, next, c.get("user") ? c.req.raw.headers : null);

async function serverSpan(c: Context<AppEnv>, next: Next, parent: Headers | null): Promise<void> {
  const startTime = c.get("traceStart");
  c.set("traceStart", undefined);
  const method = METHODS.has(c.req.method) ? c.req.method : "_OTHER";
  const route = routeTemplate(c);
  // Null for a malformed Host header, which public routes answer all the same.
  const url = URL.parse(c.req.url);
  await withSpan(
    route ? `${method} ${route}` : method,
    async (span) => {
      await next();
      // bodyLimit runs outside this span and turns its own error into a 413 afterwards.
      const tooLarge = c.error?.name === "BodyLimitError";
      const status = tooLarge ? 413 : c.res.status;
      span.setAttributes({ "http.response.status_code": status });
      if (c.error && !tooLarge) span.recordError(c.error);
      else if (status >= 500) span.recordError({ name: String(status) });
    },
    {
      kind: "server",
      metric: "http.server.request.duration",
      parent,
      startTime,
      attributes: {
        "http.request.method": method,
        "http.route": route,
        // Never the query string: it can hold a password or a signature. No path without
        // a route either: `/share//<token>` is a 404, but the token in it is live.
        "url.path": route && redactShareToken(c.req.path),
        "url.scheme": url?.protocol.slice(0, -1),
        "server.address": url?.hostname,
        "user_agent.original": c.req.header("user-agent"),
      },
    },
  );
}

/** `/orgs/{orgId}/ops`, or undefined when only middleware matched, so names stay few. */
function routeTemplate(c: Context<AppEnv>): string | undefined {
  const method = c.req.method === "HEAD" ? "GET" : c.req.method;
  const route = matchedRoutes(c)
    // Middleware registers as ALL on a wildcard path. `app.all("/mcp")` has none.
    .filter((r) => r.method === method || (r.method === "ALL" && !r.path.endsWith("*")))
    .at(-1);
  return route?.path.replace(/:(\w+)(?:\{[^}]*\})?\??/g, "{$1}");
}
