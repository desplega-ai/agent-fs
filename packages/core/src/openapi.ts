import { zodToJsonSchema } from "zod-to-json-schema";
import { getRegisteredOps, getOpDefinition } from "./ops/index.js";
import { profileUpdateSchema } from "./identity/users.js";
import { presenceStateSchema } from "./presence/schema.js";
import { VERSION } from "./version.js";

export function generateOpenAPISpec() {
  const ops = getRegisteredOps();

  // Build per-op request schemas
  const opSchemas: Record<string, object> = {};
  const opDescriptions: Record<string, string> = {};
  for (const name of ops) {
    const def = getOpDefinition(name)!;
    const jsonSchema = zodToJsonSchema(def.schema, { target: "openApi3" });
    // Remove $schema wrapper that zod-to-json-schema adds
    const { $schema, ...schema } = jsonSchema as any;
    opSchemas[name] = schema;
    opDescriptions[name] = def.description;
  }

  // Build the oneOf list for the dispatch endpoint
  const opOneOf = ops.map((name) => ({
    type: "object" as const,
    title: name,
    description: opDescriptions[name],
    required: ["op", ...(((opSchemas[name] as any).required as string[]) || [])],
    properties: {
      op: { type: "string", const: name },
      driveId: { type: "string", description: "Target drive ID (optional, uses default drive)" },
      ...((opSchemas[name] as any).properties || {}),
    },
    additionalProperties: false,
  }));

  const presenceState = zodToJsonSchema(presenceStateSchema, { target: "openApi3" }) as any;
  delete presenceState.$schema;
  const presenceSession = {
    type: "object",
    required: [...presenceState.required, "sessionId", "userId", "email", "displayName", "updatedAt"],
    properties: {
      ...presenceState.properties,
      sessionId: { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" },
      userId: { type: "string" }, email: { type: "string" },
      displayName: { type: "string", nullable: true },
      updatedAt: { type: "string", format: "date-time", description: "Last state change" },
    },
  };
  const presenceSnapshot = {
    type: "object", required: ["driveId", "sessions", "at"],
    properties: {
      driveId: { type: "string" }, sessions: { type: "array", items: presenceSession },
      at: { type: "string", format: "date-time" },
    },
  };
  const presenceParameters = [
    { name: "orgId", in: "path", required: true, schema: { type: "string" } },
    { name: "driveId", in: "path", required: true, schema: { type: "string" } },
  ];
  const presenceErrors = {
    "401": { description: "Missing or invalid Bearer key" },
    "404": { description: "Drive not found or the user is not a member" },
    "429": { description: "RATE_LIMITED: presence request limit or 32 sessions per user per drive exceeded" },
  };
  const errorContent = { "application/json": { schema: { $ref: "#/components/schemas/Error" } } };
  const apiKeyCreateBody = {
    type: "object",
    properties: { label: { type: "string", minLength: 1, maxLength: 100, description: "Trimmed; shown in GET /auth/keys" } },
    required: ["label"],
  };
  const apiKeyInfo = {
    type: "object",
    properties: {
      id: { type: "string", description: "`primary` for the legacy primary key" },
      label: { type: "string" },
      createdAt: { type: ["string", "null"], format: "date-time" },
      lastUsedAt: { type: ["string", "null"], format: "date-time" },
      primary: { type: "boolean" },
      orgId: { type: ["string", "null"], description: "Org the key is limited to; null for a key that reaches the whole account" },
      createdByUserId: { type: "string", description: "Who minted the key: the user, or the org admin who did" },
    },
    required: ["id", "label", "createdAt", "lastUsedAt", "primary", "orgId", "createdByUserId"],
  };
  const selfApiKeyInfo = {
    ...apiKeyInfo,
    properties: {
      ...apiKeyInfo.properties,
      current: { type: "boolean", description: "True for the key that authenticated this request" },
    },
    required: [...apiKeyInfo.required, "current"],
  };
  const createdApiKey = {
    type: "object",
    properties: {
      id: { type: "string" },
      label: { type: "string" },
      createdAt: { type: "string", format: "date-time" },
      apiKey: { type: "string", description: "Plaintext `af_` key, returned once" },
    },
    required: ["id", "label", "createdAt", "apiKey"],
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "agent-fs API",
      version: VERSION,
      description:
        "A persistent, searchable filesystem for AI agents. agent-fs is to files what agentmail is to email.",
      license: {
        name: "MIT",
        url: "https://github.com/desplega-ai/agent-fs/blob/main/LICENSE",
      },
    },
    servers: [
      {
        url: "http://localhost:7433",
        description: "Local development server",
      },
    ],
    paths: {
      "/health": {
        get: {
          summary: "Health check",
          operationId: "health",
          tags: ["System"],
          security: [],
          responses: {
            "200": {
              description: "Server is healthy",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean", const: true },
                      version: { type: "string" },
                      maxUploadBytes: {
                        type: "integer",
                        minimum: 1,
                        description: "Maximum raw upload size in bytes",
                      },
                      features: {
                        type: "array",
                        items: { type: "string" },
                        description:
                          "Optional capabilities this server supports (e.g. \"share-links\"). Absent on older servers.",
                      },
                    },
                    required: ["ok", "version", "maxUploadBytes"],
                  },
                },
              },
            },
          },
        },
      },
      "/share/{token}": {
        get: {
          summary: "Public share page",
          description:
            "Unauthenticated HTML preview of a file shared with the share-create op, with a Download button. The token is the only credential. Expired, revoked and used-up links return the same 'link expired' page (404 for an unknown token, 410 otherwise). Each successful page view counts against maxViews. A password link (share-create with password) answers 401 with a password form that shows no file details, until the request carries the session cookie set by POST /share/{token}/unlock; with it the page renders without counting another view.",
          operationId: "sharePage",
          tags: ["Share"],
          security: [],
          parameters: [
            { name: "token", in: "path", required: true, schema: { type: "string", minLength: 43, maxLength: 43 } },
          ],
          responses: {
            "200": { description: "The share page", content: { "text/html": { schema: { type: "string" } } } },
            "302": { description: "The share is a folder (kind \"site\"): redirect to /site/{token}/" },
            "401": { description: "Password link without a session: the password form", content: { "text/html": { schema: { type: "string" } } } },
            "404": { description: "Unknown token or file no longer available", content: { "text/html": { schema: { type: "string" } } } },
            "410": { description: "Link expired, revoked or used up", content: { "text/html": { schema: { type: "string" } } } },
            "429": { description: "Too many requests from this address" },
          },
        },
      },
      "/share/{token}/unlock": {
        post: {
          summary: "Unlock a password share link",
          description:
            "Form POST (application/x-www-form-urlencoded, field `password`, body at most 1 KB) from the password form. A correct password counts one view and sets an HttpOnly, SameSite=Lax session cookie scoped to /share/{token} (Secure on https) that opens the page, /raw and /download for 12 hours, capped at the link's expiry, then redirects (303) to the page. A used-up link keeps working for the session that spent its last view. 5 wrong guesses from one address in 15 minutes lock that address out of this link; 50 from all addresses in an hour lock the link for every address without a session (and record one `share_unlock_locked` event). A password in the query string is never accepted.",
          operationId: "shareUnlock",
          tags: ["Share"],
          security: [],
          parameters: [
            { name: "token", in: "path", required: true, schema: { type: "string", minLength: 43, maxLength: 43 } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/x-www-form-urlencoded": {
                schema: { type: "object", properties: { password: { type: "string" } }, required: ["password"] },
              },
            },
          },
          responses: {
            "303": { description: "Correct password: session cookie set, redirect to /share/{token}" },
            "401": { description: "Wrong password: the form with an error", content: { "text/html": { schema: { type: "string" } } } },
            "404": { description: "Unknown token" },
            "410": { description: "Link expired, revoked or used up" },
            "413": { description: "Body larger than 1 KB" },
            "429": { description: "Too many wrong guesses: the form with the wait, and Retry-After" },
          },
        },
      },
      "/share/{token}/raw": {
        get: {
          summary: "Inline bytes for a share embed",
          description:
            "Serves the shared file inline, through this server on every storage backend. Only images, PDF, audio, video and HTML; SVG is never served inline. Honors one `Range`, except for HTML. An HTML page is at most 25 MB and comes with `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; frame-ancestors 'self'`, so it runs in an opaque origin whether framed by the share page or opened on its own. Does not count as a view.",
          operationId: "shareRaw",
          tags: ["Share"],
          security: [],
          parameters: [
            { name: "token", in: "path", required: true, schema: { type: "string", minLength: 43, maxLength: 43 } },
          ],
          responses: {
            "200": { description: "File bytes" },
            "206": { description: "The requested byte range" },
            "404": { description: "Not found or not embeddable" },
            "410": { description: "Link expired, revoked or used up" },
            "416": { description: "The range starts past the end of the file" },
          },
        },
      },
      "/share/{token}/download": {
        get: {
          summary: "Download a shared file",
          description:
            "Serves the shared file with Content-Disposition: attachment, through this server on every storage backend. Honors one `Range`. Does not count as a view.",
          operationId: "shareDownload",
          tags: ["Share"],
          security: [],
          parameters: [
            { name: "token", in: "path", required: true, schema: { type: "string", minLength: 43, maxLength: 43 } },
          ],
          responses: {
            "200": { description: "File bytes as an attachment" },
            "206": { description: "The requested byte range" },
            "404": { description: "File no longer available" },
            "410": { description: "Link expired, revoked or used up" },
            "416": { description: "The range starts past the end of the file" },
          },
        },
      },
      "/site/{token}/{path}": {
        get: {
          summary: "File of a shared folder (site share)",
          description:
            "Serves a file from a folder shared with the share-create op (kind \"site\"). An empty path or one ending in '/' serves that folder's index.html. A folder without index.html redirects (302) to its only .html/.htm file, or else returns an HTML listing of its HTML pages (other files and sub-folders are never listed); a folder with no HTML page is 404. A folder named without its trailing slash redirects (301) to the slash form when that serves a page. `/site/{token}` redirects to `/site/{token}/`. The token is the only credential. Every response is proxied through this server (no presigned redirects) and carries `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; frame-ancestors *` (an opaque origin: no cookies or storage), `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` and `Access-Control-Allow-Origin: *`. Files over 25 MB are refused. Does not count views. `/site/*` has its own per-IP rate limit (`AGENT_FS_SITE_RATE_LIMIT`, default 600/min).",
          operationId: "siteFile",
          tags: ["Share"],
          security: [],
          parameters: [
            { name: "token", in: "path", required: true, schema: { type: "string", minLength: 43, maxLength: 43 } },
            {
              name: "path",
              in: "path",
              required: true,
              description: "Path inside the shared folder; may contain '/'. Empty for index.html.",
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "File bytes, with the content type of the file name" },
            "301": { description: "Redirect to the folder form with a trailing slash" },
            "400": { description: "Path is not valid inside the folder ('.', '..', NUL, bad encoding)" },
            "404": { description: "Unknown token, not a site share, or no such file" },
            "410": { description: "Link expired or revoked" },
            "413": { description: "File is larger than 25 MB" },
            "429": { description: "Too many requests from this address" },
          },
        },
      },
      "/auth/register": {
        post: {
          summary: "Register a new user",
          operationId: "register",
          tags: ["Auth"],
          security: [],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    email: { type: "string", format: "email", maxLength: 254 },
                  },
                  required: ["email"],
                },
              },
            },
          },
          responses: {
            "200": {
              description: "User registered",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      userId: { type: "string" },
                      orgId: { type: "string" },
                      driveId: { type: "string" },
                      apiKey: { type: "string" },
                    },
                    required: ["userId", "orgId", "driveId", "apiKey"],
                  },
                },
              },
            },
            "400": {
              description: "VALIDATION_ERROR: email missing, longer than 254 characters, or without a domain while AGENT_FS_REGISTER_ALLOWED_DOMAINS is set",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Error" },
                },
              },
            },
            "403": {
              description: "REGISTRATION_DOMAIN_NOT_ALLOWED: email domain is not in AGENT_FS_REGISTER_ALLOWED_DOMAINS",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Error" },
                },
              },
            },
          },
        },
      },
      "/auth/me": {
        get: {
          summary: "Get current user info",
          description:
            "The one /auth route an org-scoped key (minted by an org admin) may call. For such a key the answer is identity only: `userId`, `email`, `displayName` and `scopedOrgId`, without the personal `defaultOrgId`/`defaultDriveId`. Every other key gets the defaults and `scopedOrgId: null`.",
          operationId: "me",
          tags: ["Auth"],
          responses: {
            "200": {
              description: "Current user",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      userId: { type: "string" },
                      email: { type: "string" },
                      displayName: { type: ["string", "null"] },
                      defaultOrgId: { type: ["string", "null"], description: "Absent for an org-scoped key" },
                      defaultDriveId: { type: ["string", "null"], description: "Absent for an org-scoped key" },
                      scopedOrgId: { type: ["string", "null"], description: "Org the calling key is limited to; null for an unscoped key" },
                    },
                    required: ["userId", "email", "displayName", "scopedOrgId"],
                  },
                },
              },
            },
          },
        },
      },
      "/auth/profile": {
        get: {
          summary: "Get your own profile",
          operationId: "getProfile",
          tags: ["Auth"],
          responses: {
            "200": { description: "Authenticated user's profile", content: {
              "application/json": { schema: { type: "object", required: ["userId", "email", "displayName"], properties: {
                userId: { type: "string" }, email: { type: "string" }, displayName: { type: ["string", "null"] },
              } } },
            } },
            "401": { description: "Unauthorized" },
          },
        },
        patch: {
          summary: "Update your own display name",
          description: "Names are trimmed and limited to 1–100 characters. Send null to clear. No target user ID is accepted.",
          operationId: "updateProfile",
          tags: ["Auth"],
          requestBody: { required: true, content: {
            "application/json": { schema: zodToJsonSchema(profileUpdateSchema, { target: "openApi3" }) },
          } },
          responses: {
            "200": { description: "Updated profile (same shape as GET /auth/profile)" },
            "400": { description: "Invalid profile fields" },
            "401": { description: "Unauthorized" },
          },
        },
      },
      "/auth/reset-key": {
        post: {
          summary: "Reset your own API key",
          description:
            "Rotates the caller's primary API key. The old key stops working immediately. Also revokes every org-scoped key of the caller (keys org admins minted); keys from POST /auth/keys keep working. Records an api_key_reset audit event.",
          operationId: "resetApiKey",
          tags: ["Auth"],
          responses: {
            "200": {
              description: "API key reset",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      apiKey: { type: "string" },
                    },
                    required: ["apiKey"],
                  },
                },
              },
            },
            "401": {
              description: "Unauthorized",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Error" },
                },
              },
            },
          },
        },
      },
      "/orgs/{orgId}": {
        patch: {
          summary: "Set the org's swarm URL (org admin only)",
          description:
            "Sets or clears the agent-swarm dashboard this org trusts for sign-in. The live UI shows a key-less visitor of an org deep link a \"Continue with <swarm host>\" action that opens <swarmUrl>/fs/continue. The value must be an absolute http or https URL without credentials, query or fragment; a trailing slash is dropped. Sending the stored value again is a no-op, so a swarm can set it on every boot. Members below admin get 403, non-members 404.",
          operationId: "updateOrg",
          tags: ["Orgs"],
          parameters: [
            { name: "orgId", in: "path", required: true, schema: { type: "string" }, description: "Organization ID" },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["swarmUrl"],
                  properties: {
                    swarmUrl: { type: ["string", "null"], format: "uri", maxLength: 2048, description: "http(s) URL, or null to clear" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "The org after the update",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id", "name", "isPersonal", "swarmUrl"],
                    properties: {
                      id: { type: "string" },
                      name: { type: "string" },
                      isPersonal: { type: "boolean" },
                      swarmUrl: { type: ["string", "null"] },
                    },
                  },
                },
              },
            },
            "400": { description: "Missing or invalid swarmUrl", content: errorContent },
            "401": { description: "Unauthorized", content: errorContent },
            "403": { description: "Caller is not an org admin", content: errorContent },
            "404": { description: "Org not found", content: errorContent },
          },
        },
      },
      "/orgs/{orgId}/public": {
        get: {
          summary: "Where to sign in to an org (no auth)",
          description:
            "Public, for a browser with no key on an org deep link. Returns only the org's swarm URL. Unknown orgs get the same null as orgs without one, so the route reveals no org names and does not confirm that an org exists. Per-IP rate limit (120/min).",
          operationId: "getOrgPublic",
          tags: ["Orgs"],
          security: [],
          parameters: [
            { name: "orgId", in: "path", required: true, schema: { type: "string" }, description: "Organization ID" },
          ],
          responses: {
            "200": {
              description: "The org's swarm URL, or null",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["swarmUrl"],
                    properties: { swarmUrl: { type: ["string", "null"] } },
                  },
                },
              },
            },
            "429": { description: "Too many requests from this address" },
          },
        },
      },
      "/orgs/{orgId}/members/{userId}/reset-key": {
        post: {
          summary: "Reset a member's API key (org admin only)",
          description:
            "For another member, mints a new API key scoped to this org (it reaches only /orgs/{orgId}/...) and revokes the member's other keys scoped to it; their primary key and their own unscoped keys keep working. For the caller's own userId, rotates the caller's primary key like POST /auth/reset-key. Org-scoped keys get 403 here. Records an api_key_reset audit event with the admin as actor.",
          operationId: "resetMemberApiKey",
          tags: ["Auth"],
          parameters: [
            {
              name: "orgId",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "Organization ID",
            },
            {
              name: "userId",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "ID of the member whose key to reset",
            },
          ],
          responses: {
            "200": {
              description: "Member's API key reset",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      apiKey: { type: "string" },
                      userId: { type: "string" },
                      email: { type: "string" },
                      keyId: { type: "string", description: "Id of the new org-scoped key (another member only)" },
                      orgId: { type: "string", description: "Org the new key is limited to (another member only)" },
                    },
                    required: ["apiKey", "userId", "email"],
                  },
                },
              },
            },
            "401": {
              description: "Unauthorized",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Error" },
                },
              },
            },
            "403": {
              description: "Caller is not an org admin",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Error" },
                },
              },
            },
            "404": {
              description: "Org not found, or userId is not a member of the org",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Error" },
                },
              },
            },
          },
        },
      },
      "/auth/keys": {
        get: {
          summary: "List your API keys",
          description:
            "Lists the caller's active keys: the primary key (id `primary`, the one register and reset-key hand out) and every non-revoked additional key, including org-scoped keys an org admin minted for the caller. Never returns hashes or plaintext. `createdAt` and `lastUsedAt` are null for the primary key. `lastUsedAt` is refreshed at most once per minute per key. Org-scoped keys get 403 here.",
          operationId: "listApiKeys",
          tags: ["Auth"],
          responses: {
            "200": {
              description: "Active keys, primary first",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { keys: { type: "array", items: selfApiKeyInfo } },
                    required: ["keys"],
                  },
                },
              },
            },
            "401": { description: "Unauthorized", content: errorContent },
          },
        },
        post: {
          summary: "Create an additional API key",
          description:
            "Mints a new key for the caller next to the existing ones; no other key changes. The key reaches the whole account, like the primary. The plaintext key is returned once and never stored. Records an api_key_created audit event in the caller's personal org. Org-scoped keys get 403 here.",
          operationId: "createApiKey",
          tags: ["Auth"],
          requestBody: {
            required: true,
            content: { "application/json": { schema: apiKeyCreateBody } },
          },
          responses: {
            "201": {
              description: "Key created",
              content: { "application/json": { schema: createdApiKey } },
            },
            "400": { description: "Missing or invalid label", content: errorContent },
            "401": { description: "Unauthorized", content: errorContent },
          },
        },
      },
      "/auth/keys/{keyId}": {
        delete: {
          summary: "Revoke one of your API keys",
          description:
            "Revokes the key immediately. Any key may be revoked, including `primary`, the key making the request, and the last remaining key. A user with no keys left is locked out until an org admin runs POST /orgs/{orgId}/members/{userId}/reset-key, which mints a new primary key. Records an api_key_revoked audit event in the caller's personal org.",
          operationId: "revokeApiKey",
          tags: ["Auth"],
          parameters: [
            {
              name: "keyId",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "Key id from GET /auth/keys, or `primary`",
            },
          ],
          responses: {
            "200": {
              description: "Key revoked",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { ok: { type: "boolean" } },
                    required: ["ok"],
                  },
                },
              },
            },
            "401": { description: "Unauthorized", content: errorContent },
            "404": { description: "No active key with this id belongs to the caller", content: errorContent },
          },
        },
      },
      "/orgs/{orgId}/members/{userId}/keys": {
        post: {
          summary: "Create an additional API key for a member (org admin only)",
          description:
            "Org admins can mint an extra key for a member of the org without touching the member's existing keys (reset-key, by contrast, rotates the primary key). The key is scoped to this org: it authenticates as the member only on /orgs/{orgId} and the routes under it, with the member's current role; every other path returns 403, and so does POST /orgs/{orgId}/members/{userId}/reset-key. It is revoked when the member leaves the org, when the minting admin leaves the org or loses admin there, and when the member runs their own POST /auth/reset-key. The plaintext key is returned once and never stored. Records an api_key_created audit event in this org with the admin as actor.",
          operationId: "createMemberApiKey",
          tags: ["Auth"],
          parameters: [
            {
              name: "orgId",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "Organization ID",
            },
            {
              name: "userId",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "ID of the member to mint a key for",
            },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: apiKeyCreateBody } },
          },
          responses: {
            "201": {
              description: "Key created",
              content: {
                "application/json": {
                  schema: {
                    ...createdApiKey,
                    properties: {
                      ...createdApiKey.properties,
                      userId: { type: "string" },
                      orgId: { type: "string", description: "The org the key is limited to" },
                    },
                    required: [...createdApiKey.required, "userId", "orgId"],
                  },
                },
              },
            },
            "400": { description: "Missing or invalid label", content: errorContent },
            "401": { description: "Unauthorized", content: errorContent },
            "403": { description: "Caller is not an org admin", content: errorContent },
            "404": { description: "Org not found, or userId is not a member of the org", content: errorContent },
          },
        },
      },
      "/orgs/{orgId}/drives/{driveId}/presence": {
        get: {
          summary: "Get drive presence", operationId: "getPresence", tags: ["Drives"],
          description: "Any drive member can read the in-memory snapshot. Presence expires after 45 seconds without a PUT.",
          parameters: presenceParameters,
          responses: {
            "200": { description: "Presence snapshot", content: { "application/json": { schema: presenceSnapshot } } },
            ...presenceErrors,
          },
        },
      },
      "/orgs/{orgId}/drives/{driveId}/presence/{sessionId}": {
        parameters: [...presenceParameters, {
          name: "sessionId", in: "path", required: true,
          schema: { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" },
        }],
        put: {
          summary: "Update a presence session", operationId: "putPresence", tags: ["Drives"],
          description: "Any drive member can insert or replace their session. Unknown body keys are stripped. Equal states refresh TTL without broadcasting.",
          requestBody: { required: true, content: { "application/json": { schema: presenceState } } },
          responses: {
            "200": { description: "Presence session", content: { "application/json": { schema: {
              type: "object", required: ["session"], properties: { session: presenceSession },
            } } } },
            "400": { description: "VALIDATION_ERROR: invalid sessionId or body" },
            "409": { description: "EDIT_CONFLICT: sessionId belongs to another user" },
            ...presenceErrors,
          },
        },
        delete: {
          summary: "Delete a presence session", operationId: "deletePresence", tags: ["Drives"],
          description: "Only the owner can delete a session. An unknown session also succeeds.",
          responses: {
            "200": { description: "Session removed or unknown", content: { "application/json": { schema: {
              type: "object", required: ["ok"], properties: { ok: { type: "boolean", const: true } },
            } } } },
            "400": { description: "VALIDATION_ERROR: invalid sessionId" },
            "409": { description: "EDIT_CONFLICT: sessionId belongs to another user" },
            ...presenceErrors,
          },
        },
      },
      "/orgs/{orgId}/drives/{driveId}/events": {
        get: {
          summary: "Stream drive changes",
          operationId: "watchDrive",
          tags: ["Drives"],
          description:
            "Drive members can stream committed changes with Bearer authentication. The first event is ready. Heartbeat comments (: ping) arrive every 5 seconds. Each user can open at most 8 concurrent streams. Events are live only, with no replay.",
          parameters: [
            { name: "presence", in: "query", schema: { type: "string", enum: ["1"] }, description: "Opt in to presence frames. Without presence=1 no presence frames are sent." },
            { name: "sessionId", in: "query", schema: { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" }, description: "With presence=1, bind a valid sessionId. The last stream to close removes its session." },
            { name: "orgId", in: "path", required: true, schema: { type: "string" } },
            { name: "driveId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "SSE frames use event: <name> and data: <JSON>, followed by a blank line.",
              content: { "text/event-stream": {
                schema: { type: "string" },
                example: 'event: ready\ndata: {"driveId":"drive-id","at":"2026-09-30T12:00:00.000Z"}\n\n: ping\n\n',
              } },
              "x-sse-events": {
                "presence.snapshot": { ...presenceSnapshot, description: "Only sent when presence=1, immediately after ready." },
                "presence.updated": {
                  type: "object", description: "Only sent when presence=1.",
                  required: ["type", "driveId", "session", "at"],
                  properties: {
                    type: { type: "string", const: "presence.updated" }, driveId: { type: "string" },
                    session: presenceSession, at: { type: "string", format: "date-time" },
                  },
                },
                "presence.left": {
                  type: "object", description: "Only sent when presence=1.",
                  required: ["type", "driveId", "sessionId", "userId", "at"],
                  properties: {
                    type: { type: "string", const: "presence.left" }, driveId: { type: "string" },
                    sessionId: { type: "string" }, userId: { type: "string" }, at: { type: "string", format: "date-time" },
                  },
                },
                ready: {
                  type: "object",
                  required: ["driveId", "at"],
                  properties: { driveId: { type: "string" }, at: { type: "string", format: "date-time" } },
                },
                "file.changed": {
                  type: "object",
                  required: ["type", "driveId", "path", "version", "operation", "actor", "at"],
                  properties: {
                    type: { type: "string", const: "file.changed" },
                    driveId: { type: "string" },
                    path: { type: "string" },
                    version: { type: "integer", minimum: 1 },
                    operation: { type: "string", enum: ["write", "edit", "append", "delete", "revert"] },
                    actor: { type: "string", description: "User ID of the actor" },
                    at: { type: "string", format: "date-time" },
                  },
                },
                "comment.changed": {
                  type: "object",
                  required: ["type", "driveId", "path", "commentId", "parentId", "action", "actor", "at"],
                  properties: {
                    type: { type: "string", const: "comment.changed" },
                    driveId: { type: "string" },
                    path: { type: "string" },
                    commentId: { type: "string" },
                    parentId: { type: ["string", "null"] },
                    action: { type: "string", enum: ["created", "updated", "resolved", "reopened", "deleted"] },
                    actor: { type: "string", description: "User ID of the actor" },
                    at: { type: "string", format: "date-time" },
                  },
                },
              },
            },
            "401": { description: "Missing or invalid Bearer key" },
            "404": { description: "Drive not found or the user is not a member" },
            "409": { description: "EDIT_CONFLICT: with presence=1, the sessionId belongs to another user" },
            "429": { description: "Concurrent stream cap or request rate limit exceeded" },
          },
        },
      },
      "/orgs/{orgId}/ops": {
        post: {
          summary: "Dispatch a file operation",
          operationId: "dispatchOp",
          tags: ["Operations"],
          description:
            "All file operations go through this single endpoint. The `op` field determines which operation to execute.",
          parameters: [
            {
              name: "orgId",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "Organization ID",
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  oneOf: opOneOf,
                  discriminator: {
                    propertyName: "op",
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Operation result (varies by op)",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    description:
                      "Response shape depends on the operation. See each op's description for details.",
                  },
                },
              },
            },
            "400": {
              description: "Validation error",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/Error",
                  },
                },
              },
            },
            "401": {
              description: "Unauthorized",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/Error",
                  },
                },
              },
            },
            "403": {
              description: "Permission denied (RBAC)",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/Error",
                  },
                },
              },
            },
            "404": {
              description: "File or resource not found",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/Error",
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "API key obtained from /auth/register",
        },
      },
      schemas: {
        Error: {
          type: "object",
          properties: {
            error: { type: "string" },
            message: { type: "string" },
          },
          required: ["error", "message"],
        },
      },
    },
    security: [{ bearerAuth: [] }],
  };
}
