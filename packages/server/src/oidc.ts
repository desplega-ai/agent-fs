/**
 * SPIKE (auth-server): accept access tokens from the swarm's auth server.
 *
 * agent-fs stays a plain OAuth resource server: it verifies an RFC 9068 JWT
 * offline against the issuer's JWKS and maps the verified email to its own
 * `users` row. Org and drive roles stay in agent-fs (org_members,
 * drive_members). API keys (`af_...`) keep working unchanged for agents.
 *
 *   AGENT_FS_OIDC_ISSUER     issuer URL (enables the feature)
 *   AGENT_FS_OIDC_AUDIENCE   this API's resource identifier (the `aud` claim)
 *   AGENT_FS_OIDC_CLIENT_ID  client id the live app uses (default agent-fs-live)
 *   AGENT_FS_OIDC_JWKS_URL   optional, when the issuer is reached by another
 *                            hostname inside the compose network
 */
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import {
  acceptOpenInvitesForVerifiedEmail,
  createUser,
  resolveUserByEmail,
} from "@/core";
import type { DB } from "@/core";

export interface OidcConfig {
  issuer: string;
  audience: string;
  clientId: string;
  jwksUrl: string;
}

export function getOidcConfig(env: Record<string, string | undefined> = process.env): OidcConfig | null {
  const issuer = env.AGENT_FS_OIDC_ISSUER?.replace(/\/$/, "");
  const audience = env.AGENT_FS_OIDC_AUDIENCE?.replace(/\/$/, "");
  if (!issuer || !audience) return null;
  return {
    issuer,
    audience,
    clientId: env.AGENT_FS_OIDC_CLIENT_ID ?? "agent-fs-live",
    // better-auth serves the key set under its base path. shortcut: fixed path,
    // upgrade to reading `jwks_uri` from the discovery document.
    jwksUrl: env.AGENT_FS_OIDC_JWKS_URL ?? `${issuer}/api/auth/jwks`,
  };
}

/** API keys are `af_<hex>`; a JWS compact token has exactly two dots. */
export function looksLikeJwt(token: string): boolean {
  return !token.startsWith("af_") && token.split(".").length === 3;
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export type OidcUser = { id: string; email: string };

export class OidcAuthError extends Error {}

export async function verifyOidcToken(config: OidcConfig, token: string): Promise<JWTPayload> {
  let jwks = keySets.get(config.jwksUrl);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(config.jwksUrl));
    keySets.set(config.jwksUrl, jwks);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: config.issuer,
      audience: config.audience,
      typ: "at+jwt", // access tokens only: an ID token or a session JWT is refused
    });
    return payload;
  } catch (err) {
    throw new OidcAuthError(err instanceof Error ? err.message : "invalid token");
  }
}

/**
 * Map a verified token to an agent-fs user. First sight of an email creates
 * the account (with its personal org) and applies every open org invite
 * addressed to that email, so an invited teammate lands inside the org with
 * no accept step and no key.
 */
export function resolveOidcUser(db: DB, payload: JWTPayload): OidcUser {
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email || payload.email_verified !== true) {
    throw new OidcAuthError("token has no verified email");
  }
  const lookup = resolveUserByEmail(db, email);
  if (lookup.kind === "ambiguous") throw new OidcAuthError(`several accounts match ${email}`);
  const user = lookup.kind === "found" ? lookup.user : createUser(db, { email }).user;
  acceptOpenInvitesForVerifiedEmail(db, { userId: user.id, email });
  return user;
}
