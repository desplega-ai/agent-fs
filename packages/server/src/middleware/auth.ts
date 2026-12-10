import type { Context, Next } from "hono";
import { getUserByApiKey } from "@/core";
import type { DB } from "@/core";
import { OidcAuthError, getOidcConfig, looksLikeJwt, resolveOidcUser, verifyOidcToken } from "../oidc.js";

// Paths that don't require authentication
const PUBLIC_PATHS = ["/auth/register", "/auth/oidc-config", "/health", "/ready"];

/**
 * An org-scoped key (minted by an org admin) only reaches `/orgs/<scopeOrgId>`
 * and the routes under it, plus `GET /auth/me`, which answers it with a
 * read-only identity (no personal defaults) so a client holding only such a
 * key can tell who it is. Everything else (the rest of `/auth/*`, `/mcp`,
 * `/invites`, other orgs, the org list) is refused, so the key can neither act
 * outside the org nor mint, list, revoke or reset the user's other keys. The
 * segment is compared raw: Hono's `:orgId` param is matched from the same
 * segment.
 */
export function scopedKeyAllows(path: string, scopeOrgId: string, method = "GET"): boolean {
  if (path === "/auth/me") return method === "GET";
  const parts = path.split("/");
  return parts[0] === "" && parts[1] === "orgs" && parts[2] === scopeOrgId;
}

export function authMiddleware(db: DB) {
  return async (c: Context, next: Next) => {
    const path = new URL(c.req.url).pathname;

    if (PUBLIC_PATHS.includes(path)) {
      return next();
    }

    const authHeader = c.req.header("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return c.json(
        {
          error: "UNAUTHORIZED",
          message: "Missing or invalid Authorization header",
          suggestion: "Include 'Authorization: Bearer <api_key>' header",
        },
        401
      );
    }

    const apiKey = authHeader.slice(7);

    // SPIKE (auth-server): a human's request carries a JWT access token from
    // the swarm's auth server instead of an API key.
    const oidc = getOidcConfig();
    if (oidc && looksLikeJwt(apiKey)) {
      try {
        const payload = await verifyOidcToken(oidc, apiKey);
        const oidcUser = resolveOidcUser(db, payload);
        c.set("user", oidcUser);
        c.set("apiKeyId", "oidc");
        c.set("scopeOrgId", null);
        return next();
      } catch (err) {
        if (!(err instanceof OidcAuthError)) throw err;
        return c.json(
          {
            error: "UNAUTHORIZED",
            message: `Invalid access token: ${err.message}`,
            suggestion: "Sign in again",
          },
          401
        );
      }
    }

    const user = getUserByApiKey(db, apiKey);

    if (!user) {
      return c.json(
        {
          error: "UNAUTHORIZED",
          message: "Invalid API key",
          suggestion: "Register with POST /auth/register",
        },
        401
      );
    }

    if (user.scopeOrgId && !scopedKeyAllows(path, user.scopeOrgId, c.req.method)) {
      return c.json(
        {
          error: "FORBIDDEN",
          message: "This API key is limited to one org",
          suggestion: `Use it only under /orgs/${user.scopeOrgId}/`,
        },
        403
      );
    }

    c.set("user", { id: user.id, email: user.email });
    c.set("apiKeyId", user.keyId);
    c.set("scopeOrgId", user.scopeOrgId);
    return next();
  };
}
