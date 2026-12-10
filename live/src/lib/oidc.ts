/**
 * SPIKE (auth-server): sign in to an agent-fs server through the swarm's auth
 * server (OIDC authorization code + PKCE, public client). Replaces the key
 * handoff for servers that advertise an issuer on `GET /auth/oidc-config`.
 *
 * The browser never sees an API key. It holds a short-lived access token for
 * this one API (`aud` = the agent-fs API URL) and a rotating refresh token.
 */
import {
  getCredentials,
  saveCredential,
  setActiveCredential,
  type Credential,
} from "@/stores/credentials"

export interface OidcServerConfig {
  issuer: string
  clientId: string
  audience: string
}

interface PendingLogin {
  endpoint: string
  next: string
  verifier: string
  config: OidcServerConfig
  tokenEndpoint: string
}

const PENDING_PREFIX = "agent-fs-oidc:"
export const OIDC_CALLBACK_PATH = "/auth/callback"

const normalize = (url: string) => url.replace(/\/+$/, "")

/** `?apiUrl=` on the link, else the build's default server (self-hosted live app). */
export function oidcEndpointFor(search: string): string | null {
  const fromLink = new URLSearchParams(search).get("apiUrl")
  const fallback = import.meta.env.VITE_DEFAULT_API_URL as string | undefined
  const value = (fromLink || fallback || "").trim()
  return /^https?:\/\//.test(value) ? normalize(value) : null
}

export async function fetchOidcConfig(endpoint: string): Promise<OidcServerConfig | null> {
  try {
    const res = await fetch(`${normalize(endpoint)}/auth/oidc-config`)
    if (!res.ok) return null
    const body = (await res.json()) as { oidc: OidcServerConfig | null }
    return body.oidc ?? null
  } catch {
    return null
  }
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

async function discover(issuer: string): Promise<{ authorization_endpoint: string; token_endpoint: string }> {
  const res = await fetch(`${normalize(issuer)}/.well-known/openid-configuration`)
  if (!res.ok) throw new Error("The sign-in server did not answer")
  return res.json()
}

/** Redirects the browser to the auth server. Resolves only if it could not. */
export async function startOidcLogin(endpoint: string, config: OidcServerConfig, next: string): Promise<void> {
  const meta = await discover(config.issuer)
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)))
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))))
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)))
  const pending: PendingLogin = { endpoint: normalize(endpoint), next, verifier, config, tokenEndpoint: meta.token_endpoint }
  sessionStorage.setItem(PENDING_PREFIX + state, JSON.stringify(pending))
  const url = new URL(meta.authorization_endpoint)
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: window.location.origin + OIDC_CALLBACK_PATH,
    scope: "openid profile email offline_access",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: config.audience,
  }).toString()
  window.location.assign(url.toString())
}

interface TokenResponse {
  access_token: string
  refresh_token?: string
  expires_in: number
}

function storeTokens(endpoint: string, config: OidcServerConfig, tokenEndpoint: string, tokens: TokenResponse, previous?: Credential): Credential {
  const id = previous?.id ?? `oidc:${endpoint}`
  const credential: Credential = {
    id,
    name: previous?.name ?? new URL(endpoint).host,
    endpoint,
    apiKey: tokens.access_token,
    oidc: {
      issuer: config.issuer,
      clientId: config.clientId,
      audience: config.audience,
      tokenEndpoint,
      refreshToken: tokens.refresh_token ?? previous?.oidc?.refreshToken,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    },
  }
  saveCredential(credential)
  return credential
}

/** Finishes the redirect on `/auth/callback`. Returns the in-app path to open. */
export async function finishOidcLogin(search: string): Promise<string> {
  const params = new URLSearchParams(search)
  const state = params.get("state") ?? ""
  const raw = sessionStorage.getItem(PENDING_PREFIX + state)
  sessionStorage.removeItem(PENDING_PREFIX + state)
  if (!raw) throw new Error("This sign-in did not start in this browser tab")
  const pending = JSON.parse(raw) as PendingLogin
  if (params.get("error")) throw new Error(params.get("error_description") ?? params.get("error")!)
  // RFC 9207: the response must come from the issuer we sent the browser to.
  if (params.get("iss") && params.get("iss") !== pending.config.issuer) throw new Error("Unexpected sign-in server")
  const code = params.get("code")
  if (!code) throw new Error("The sign-in server returned no code")
  const res = await fetch(pending.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: pending.config.clientId,
      code,
      redirect_uri: window.location.origin + OIDC_CALLBACK_PATH,
      code_verifier: pending.verifier,
      resource: pending.config.audience,
    }),
  })
  if (!res.ok) throw new Error("The sign-in server refused the code")
  const credential = storeTokens(pending.endpoint, pending.config, pending.tokenEndpoint, (await res.json()) as TokenResponse)
  setActiveCredential(credential.id)
  localStorage.removeItem("agent-fs-active-org")
  localStorage.removeItem("agent-fs-active-drive")
  return pending.next || "/"
}

/** Trades the refresh token for a new access token. Null when sign-in is needed again. */
export async function refreshOidcCredential(credential: Credential): Promise<Credential | null> {
  const oidc = credential.oidc
  if (!oidc?.refreshToken) return null
  const res = await fetch(oidc.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: oidc.clientId,
      refresh_token: oidc.refreshToken,
      resource: oidc.audience,
    }),
  }).catch(() => null)
  if (!res?.ok) return null
  return storeTokens(credential.endpoint, oidc, oidc.tokenEndpoint, (await res.json()) as TokenResponse, credential)
}

export function findOidcCredential(endpoint: string): Credential | null {
  return getCredentials().find((c) => c.oidc && c.endpoint === normalize(endpoint)) ?? null
}
