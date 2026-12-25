// IPC request handlers.
//
// One handler per FUSE op, dispatched by the request's `op` field. Each runs
// in-process via `dispatchOp` / `writeRaw` so the daemon never round-trips
// through HTTP loopback. RBAC + versioning + indexing flow through the same
// path as the JSON op route:
//   - write paths (`open_write`, `create_file`, `truncate`) require
//     editor-or-better — enforced inside `writeRaw` itself;
//   - `unlink` / `rename` go through `dispatchOp` ("rm" / "mv", editor ops);
//   - read/list/getattr paths stay viewer-accessible.
//
// Wire encoding mirrors the Rust helper's `serde` enums (see
// `packages/fuse-helper/src/ipc.rs` — `#[serde(rename_all = "snake_case")]`):
//   - Requests are `{ op: "<snake_case>", ...fields }`.
//   - Responses are `{ <snake_case variant>: { ...fields } }` for data
//     variants, or bare strings `"ok"` / `"pong"` for the unit variants.

import {
  dispatchOp,
  writeRaw,
  resolveContext,
  listDrivesForUser,
  listUserOrgs,
  getHeadVersionRow,
  getUserByApiKey,
  getS3Key,
  withSpan,
  NotFoundError,
} from "@/core";
import { liveFolderPrefixes } from "@/core/ops/path-kind.js";
import { normalizePrefix } from "@/core/ops/paths.js";
import type { DB, OtelSpan, StorageAdapter, EmbeddingProvider } from "@/core";

export interface IpcContext {
  db: DB;
  s3: StorageAdapter;
  embeddingProvider: EmbeddingProvider | null;
  appUrl?: string;
  /**
   * Resolve the bearer-equivalent API key for IPC calls. The daemon runs in
   * single-user local mode; the key lives in `~/.agent-fs/config.json` (the
   * same one the CLI's `ApiClient` reads). Returning `null` causes handlers
   * that need a user to respond with an AUTH error.
   */
  resolveApiKey: () => string | null;
}

// ---------------------------------------------------------------------------
// Wire-shape helpers
// ---------------------------------------------------------------------------

interface ErrorResponse {
  error: {
    http_status: number;
    code: string | null;
    message: string;
  };
}

function err(http_status: number, code: string | null, message: string): ErrorResponse {
  return { error: { http_status, code, message } };
}

/** By `code`, never by class name: the published bundle is minified, and that renames the classes. */
function classifyError(e: any): ErrorResponse {
  const msg = String(e?.message ?? e ?? "unknown error");
  switch (e?.code) {
    case "EDIT_CONFLICT":
      return err(409, "EDIT_CONFLICT", msg);
    case "NOT_FOUND":
      return err(404, "NOT_FOUND", msg);
    case "PERMISSION_DENIED":
      return err(403, "PERMISSION_DENIED", msg);
    case "VALIDATION_ERROR":
      return err(415, "VALIDATION", msg);
    case "QUOTA_EXCEEDED":
      return err(413, "QUOTA_EXCEEDED", msg);
    case "STORAGE_UNAVAILABLE":
      return err(503, "STORAGE_UNAVAILABLE", msg);
    case "INDEXING_IN_PROGRESS":
      return err(503, "INDEXING_IN_PROGRESS", msg);
    case "EMBEDDING_PROVIDER_ERROR":
      return err(502, "EMBEDDING_PROVIDER_ERROR", msg);
  }
  // Unknown user/auth issue from the resolver, which writes this name itself
  if (e?.name === "AuthError" || /no.*api.*key|no.*user/i.test(msg)) {
    return err(401, "AUTH_MISSING", msg);
  }
  return err(500, "INTERNAL", msg);
}

// ---------------------------------------------------------------------------
// Auth resolver
// ---------------------------------------------------------------------------

interface AuthState {
  userId: string;
  email: string;
}

async function resolveAuth(ctx: IpcContext): Promise<AuthState> {
  const key = ctx.resolveApiKey();
  if (!key) {
    const e: any = new Error("daemon has no API key configured");
    e.name = "AuthError";
    throw e;
  }
  const user = await getUserByApiKey(ctx.db, key);
  if (!user) {
    const e: any = new Error("API key did not resolve to a user");
    e.name = "AuthError";
    throw e;
  }
  // IPC ops address any drive the user can reach, so an org-scoped key
  // (minted by an org admin) cannot be confined here. Refuse it.
  if (user.scopeOrgId) {
    const e: any = new Error("API key is limited to one org; the daemon needs one of your own keys");
    e.name = "AuthError";
    throw e;
  }
  return { userId: user.id, email: user.email };
}

// ---------------------------------------------------------------------------
// Per-op handlers
// ---------------------------------------------------------------------------

interface Request {
  op: string;
  // op-specific fields:
  drive?: string;
  path?: string;
  from_path?: string;
  to_drive?: string;
  to_path?: string;
  size?: number;
  base_version?: number | null;
  content_hash?: string;
  bytes?: Uint8Array | Buffer;
  line?: string;
  client_version?: string;
  pid?: number;
  head_version?: number;
  base_hash?: string;
  attempted_hash?: string;
}

interface VisibleDrive {
  slug: string;
  id: string;
  orgId: string;
  isDefault: boolean;
  isPersonalOrg: boolean;
}

/**
 * Every drive the user can see, each with a slug that names only that drive.
 * Drive names repeat across orgs (every org starts with "default"), so a name
 * shared by several drives gets a `-<first 8 of the drive id>` suffix on all
 * of them; none keeps the bare name, so the result never depends on org order.
 */
async function listVisibleDrives(ctx: IpcContext, userId: string): Promise<VisibleDrive[]> {
  const drives: VisibleDrive[] = [];
  for (const org of await listUserOrgs(ctx.db, userId)) {
    for (const d of await listDrivesForUser(ctx.db, org.id, userId)) {
      drives.push({ slug: d.name, id: d.id, orgId: org.id, isDefault: d.isDefault, isPersonalOrg: org.isPersonal });
    }
  }
  const countBy = (key: (d: VisibleDrive) => string) => {
    const counts = new Map<string, number>();
    for (const d of drives) counts.set(key(d), (counts.get(key(d)) ?? 0) + 1);
    return counts;
  };
  const names = countBy((d) => d.slug);
  for (const d of drives) if (names.get(d.slug)! > 1) d.slug = `${d.slug}-${d.id.slice(0, 8)}`;
  // A suffixed slug can still equal another drive's literal name; the id is unique.
  const slugs = countBy((d) => d.slug);
  for (const d of drives) if (slugs.get(d.slug)! > 1) d.slug = d.id;
  return drives;
}

/**
 * Resolve the org + drive for an IPC request. `drive` is a drive id or a slug
 * from `listVisibleDrives`; a bare name shared by several drives is not found.
 */
async function resolveDrive(
  ctx: IpcContext,
  userId: string,
  driveRef: string
): Promise<{ orgId: string; driveId: string }> {
  // Cheapest path: drive ref already an id (uuid).
  try {
    const resolved = await resolveContext(ctx.db, { userId, driveId: driveRef });
    return { orgId: resolved.orgId, driveId: resolved.driveId };
  } catch {
    /* fall through to slug lookup */
  }
  const match = (await listVisibleDrives(ctx, userId)).find((d) => d.slug === driveRef);
  if (match) {
    return { orgId: match.orgId, driveId: match.id };
  }
  throw new NotFoundError(`Drive not found: ${driveRef}`);
}

function buildOpCtx(
  ctx: IpcContext,
  auth: AuthState,
  orgId: string,
  driveId: string
) {
  return {
    db: ctx.db,
    s3: ctx.s3,
    orgId,
    driveId,
    userId: auth.userId,
    embeddingProvider: ctx.embeddingProvider,
    appUrl: ctx.appUrl,
  };
}

// ---------------------------------------------------------------------------
// Public dispatch
// ---------------------------------------------------------------------------

export async function dispatchIpc(ctx: IpcContext, body: unknown): Promise<unknown> {
  if (!body || typeof body !== "object") {
    return err(400, "VALIDATION", "request body must be an object");
  }
  const req = body as Request;
  const run = async (span?: OtelSpan) => {
    try {
      return await dispatch(ctx, req);
    } catch (e) {
      span?.recordError(e);
      return classifyError(e);
    }
  };
  if (req.op === "ping" || req.op === "hello") return run();
  // The mount's counterpart of an HTTP request: local socket, no caller trace.
  return withSpan(`ipc ${/^[a-z_]{1,24}$/.test(req.op) ? req.op : "_OTHER"}`, run, { kind: "server", parent: null });
}

async function dispatch(ctx: IpcContext, req: Request): Promise<unknown> {
  switch (req.op) {
    case "ping":
      return "pong";

    case "hello":
      // Stateless v1 — we acknowledge but don't persist per-conn state in
      // this minimal handler. The plan's MountSession lives in sidecar.ts
      // and is hooked up by the daemon's connect callback (out of scope of
      // a pure dispatcher).
      return "ok";

    case "list_drives": {
      const auth = await resolveAuth(ctx);
      const drives = (await listVisibleDrives(ctx, auth.userId)).map((d) => ({ slug: d.slug, id: d.id, org_id: d.orgId }));
      return { drives };
    }

    case "default_drive_slug": {
      const auth = await resolveAuth(ctx);
      const drives = await listVisibleDrives(ctx, auth.userId);
      // The personal org's default drive, else the first default-marked drive, else any.
      const def =
        drives.find((d) => d.isPersonalOrg && d.isDefault) ?? drives.find((d) => d.isDefault) ?? drives[0];
      return { default_drive_slug: def?.slug ?? null };
    }

    case "get_attr": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const path = req.path!;
      const opCtx = buildOpCtx(ctx, auth, orgId, driveId);
      try {
        const stat = (await dispatchOp(opCtx, "stat", { path })) as any;
        return {
          attr: {
            kind: "File",
            size: stat.size,
            mtime_unix: Math.floor(new Date(stat.modifiedAt).getTime() / 1000),
            version: stat.currentVersion ?? null,
            content_hash: stat.contentHash ?? null,
          },
        };
      } catch (e: any) {
        if (e?.code === "NOT_FOUND") {
          try {
            // The rule `ls` has for a subfolder. A listing would tell the same, at the cost of every entry.
            const prefix = getS3Key(orgId, driveId, normalizePrefix(path));
            if ((await liveFolderPrefixes(opCtx, [prefix])).length > 0) {
              return {
                attr: {
                  kind: "Dir",
                  size: 0,
                  mtime_unix: 0,
                  version: null,
                  content_hash: null,
                },
              };
            }
          } catch {
            /* fall through */
          }
        }
        throw e;
      }
    }

    case "read_dir": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const path = req.path ?? "/";
      const opCtx = buildOpCtx(ctx, auth, orgId, driveId);
      const lsRes = (await dispatchOp(opCtx, "ls", { path })) as any;
      const entries = (lsRes?.entries ?? []).map((e: any) => ({
        name: e.name,
        kind: e.type === "directory" ? "Dir" : "File",
        size: e.size ?? 0,
        mtime_unix: e.modifiedAt
          ? Math.floor(new Date(e.modifiedAt).getTime() / 1000)
          : 0,
        version: null,
        content_hash: null,
      }));
      return { dir_entries: entries };
    }

    case "open_read": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const path = req.path!;
      const key = getS3Key(orgId, driveId, path);
      // The version before the bytes: a write in between then makes the save of
      // this reader a conflict. The other way round, old bytes would carry the
      // new version, and the save would overwrite that write.
      const head = await getHeadVersionRow({ db: ctx.db, driveId }, path);
      const object = await ctx.s3.getObject(key);
      return {
        open_read: {
          bytes: object.body,
          version: head?.version ?? 0,
          content_hash: head?.contentHash ?? "",
          size: object.body.length,
          mtime_unix: head?.createdAt
            ? Math.floor(new Date(head.createdAt).getTime() / 1000)
            : 0,
        },
      };
    }

    case "open_write": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const path = req.path!;
      const opCtx = buildOpCtx(ctx, auth, orgId, driveId);
      const bytes = toBytes(req.bytes);
      const result = await writeRaw(opCtx, {
        path,
        bytes,
        expectedVersion: req.base_version ?? undefined,
      });
      return {
        open_write: {
          version: result.version,
          content_hash: result.contentHash ?? "",
          deduped: result.deduped ?? false,
        },
      };
    }

    case "create_file": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const path = req.path!;
      const opCtx = buildOpCtx(ctx, auth, orgId, driveId);
      // Create-only semantics: expectedVersion: 0 ⇒ file must not exist yet.
      const result = await writeRaw(opCtx, {
        path,
        bytes: new Uint8Array(0),
        expectedVersion: 0,
      });
      return {
        open_write: {
          version: result.version,
          content_hash: result.contentHash ?? "",
          deduped: result.deduped ?? false,
        },
      };
    }

    case "truncate": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const path = req.path!;
      const size = req.size ?? 0;
      const opCtx = buildOpCtx(ctx, auth, orgId, driveId);
      // Read current bytes, truncate, write back.
      const key = getS3Key(orgId, driveId, path);
      const current = (await ctx.s3.getObject(key)).body;
      const trimmed = current.subarray(0, Math.min(size, current.length));
      const result = await writeRaw(opCtx, { path, bytes: trimmed });
      return {
        open_write: {
          version: result.version,
          content_hash: result.contentHash ?? "",
          deduped: result.deduped ?? false,
        },
      };
    }

    case "unlink": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const path = req.path!;
      const opCtx = buildOpCtx(ctx, auth, orgId, driveId);
      await dispatchOp(opCtx, "rm", { path });
      return "ok";
    }

    case "rename": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const from = req.from_path!;
      const to = req.to_path!;
      const opCtx = buildOpCtx(ctx, auth, orgId, driveId);
      await dispatchOp(opCtx, "mv", { from, to });
      return "ok";
    }

    case "mkdir": {
      // Object storage has no directory marker convention here. The namespace
      // populates on first write under the prefix. Return Ok so the kernel
      // doesn't surface a spurious error.
      await resolveAuth(ctx);
      return "ok";
    }

    case "rmdir": {
      const auth = await resolveAuth(ctx);
      const { orgId, driveId } = await resolveDrive(ctx, auth.userId, req.drive!);
      const path = req.path!;
      const opCtx = buildOpCtx(ctx, auth, orgId, driveId);
      const lsRes = (await dispatchOp(opCtx, "ls", { path })) as any;
      if (lsRes?.entries?.length > 0) {
        return err(409, "VALIDATION", "directory not empty");
      }
      return "ok";
    }

    case "record_conflict": {
      // v1: helper owns the sidecar writes; this is a logging passthrough so
      // the daemon has visibility. Out of scope here is fanout to webhooks /
      // events table.
      console.warn(
        "[agent-fs ipc] conflict:",
        JSON.stringify({
          drive: req.drive,
          path: req.path,
          base_version: req.base_version,
          head_version: req.head_version,
          bytes: req.bytes,
        })
      );
      return "ok";
    }

    case "write_status": {
      console.warn("[agent-fs ipc] status:", req.line);
      return "ok";
    }

    default:
      return err(400, "VALIDATION", `unknown op: ${req.op}`);
  }
}

function toBytes(input: unknown): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (Array.isArray(input)) return new Uint8Array(input as number[]);
  if (input == null) return new Uint8Array(0);
  if (typeof input === "string") return new TextEncoder().encode(input);
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(input)) {
    return new Uint8Array(input);
  }
  return new Uint8Array(0);
}
