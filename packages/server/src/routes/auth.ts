import { Hono } from "hono";
import {
  createUser,
  getProfile,
  getRegisterAllowedDomains,
  updateProfile,
  listUserOrgs,
  getPersonalOrgId,
  resolveContext,
  resetApiKey,
  resetApiKeyOrgless,
  createUserApiKey,
  listUserApiKeys,
  revokeUserApiKey,
} from "@/core";
import type { DB } from "@/core";
import type { AppEnv } from "../types.js";
import { getOidcConfig } from "../oidc.js";

export function authRoutes(db: DB) {
  const router = new Hono<AppEnv>();

  // SPIKE (auth-server): public. Tells the live app where to send a human to
  // sign in. `null` means this server only takes API keys.
  router.get("/oidc-config", (c) => {
    const oidc = getOidcConfig();
    return c.json({ oidc: oidc ? { issuer: oidc.issuer, clientId: oidc.clientId, audience: oidc.audience } : null });
  });

  router.post("/register", async (c) => {
    const { email } = await c.req.json();

    if (!email || typeof email !== "string") {
      return c.json(
        { error: "VALIDATION_ERROR", message: "email is required" },
        400
      );
    }

    const allowedDomains = getRegisterAllowedDomains();
    if (allowedDomains.length > 0) {
      const at = email.lastIndexOf("@");
      const domain = at === -1 ? "" : email.slice(at + 1).trim().toLowerCase();
      if (!domain) {
        return c.json(
          { error: "VALIDATION_ERROR", message: "email must include a domain" },
          400
        );
      }
      if (!allowedDomains.includes(domain)) {
        return c.json(
          {
            error: "REGISTRATION_DOMAIN_NOT_ALLOWED",
            message: "Registration is not open for this email domain",
          },
          403
        );
      }
    }

    try {
      const result = createUser(db, { email });
      const orgs = listUserOrgs(db, result.user.id);

      return c.json({
        apiKey: result.apiKey,
        userId: result.user.id,
        orgId: orgs[0]?.id,
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes("UNIQUE")) {
        return c.json(
          { error: "CONFLICT", message: "User with this email already exists" },
          409
        );
      }
      throw err;
    }
  });

  router.get("/profile", (c) => c.json(getProfile(db, c.get("user").id)));
  router.patch("/profile", async (c) =>
    c.json(updateProfile(db, c.get("user").id, await c.req.json())));

  router.get("/me", (c) => {
    const user = c.get("user");
    const scopedOrgId = c.get("scopeOrgId") ?? null;

    // An org-scoped key gets identity only: the defaults below come from the
    // user's personal context, which the key must not learn.
    if (scopedOrgId) {
      return c.json({
        userId: user.id,
        email: user.email,
        displayName: getProfile(db, user.id).displayName,
        scopedOrgId,
      });
    }

    try {
      const resolved = resolveContext(db, { userId: user.id });
      return c.json({
        userId: user.id,
        email: user.email,
        displayName: getProfile(db, user.id).displayName,
        defaultOrgId: resolved.orgId,
        defaultDriveId: resolved.driveId,
        scopedOrgId: null,
      });
    } catch {
      // If context resolution fails, return basic user info without defaults
      return c.json({
        userId: user.id,
        email: user.email,
        displayName: getProfile(db, user.id).displayName,
        defaultOrgId: null,
        defaultDriveId: null,
        scopedOrgId: null,
      });
    }
  });

  router.post("/reset-key", (c) => {
    const user = c.get("user");
    const orgs = listUserOrgs(db, user.id);

    if (orgs.length === 0) {
      // Defensive fallback: every user gets an auto-created personal org on
      // registration, so this should not happen in practice. Without an
      // orgId there is nowhere to attach the audit event, so skip it.
      console.warn(`api key reset for user ${user.id} with no orgs; no audit event recorded`);
      const { apiKey } = resetApiKeyOrgless(db, user.id);
      return c.json({ apiKey });
    }

    const result = resetApiKey(db, {
      userId: user.id,
      actorId: user.id,
      orgId: getPersonalOrgId(db, user.id) ?? orgs[0].id,
    });
    return c.json({ apiKey: result.apiKey });
  });

  // --- Additional API keys (self) ---
  //
  // Audit events go to the caller's personal org, like /reset-key. A user
  // with no orgs (should not happen) gets the key without an event.
  const auditOrgId = (userId: string) => {
    return getPersonalOrgId(db, userId) ?? listUserOrgs(db, userId)[0]?.id;
  };

  router.post("/keys", async (c) => {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const key = createUserApiKey(db, {
      userId: user.id,
      label: body?.label,
      actorId: user.id,
      orgId: auditOrgId(user.id),
    });
    return c.json({ id: key.id, label: key.label, createdAt: key.createdAt, apiKey: key.apiKey }, 201);
  });

  // `current` marks the key this request came in with, so a client can warn
  // before revoking the key it is signed in with.
  router.get("/keys", (c) => {
    const currentId = c.get("apiKeyId");
    const keys = listUserApiKeys(db, c.get("user").id).map((k) => ({ ...k, current: k.id === currentId }));
    return c.json({ keys });
  });

  router.delete("/keys/:id", (c) => {
    const user = c.get("user");
    revokeUserApiKey(db, {
      userId: user.id,
      keyId: c.req.param("id"),
      actorId: user.id,
      orgId: auditOrgId(user.id),
    });
    return c.json({ ok: true });
  });

  return router;
}
