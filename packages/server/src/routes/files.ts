import { Hono } from "hono";
import {
  resolveContext,
  writeRaw,
  getHeadVersionRow,
  getS3Key,
  parseSource,
  SOURCE_HEADER,
} from "@/core";
import type { DB, StorageAdapter, EmbeddingProvider } from "@/core";
import { normalizePath } from "@/core/ops/paths.js";
import { encodeRFC5987ValueChars, withUtf8Charset } from "@/core/ops/mime.js";
import { contentRange, rangeToServe, readRange, unsatisfiableHeaders } from "../http-range.js";
import type { AppEnv } from "../types.js";

/** The encoded `path` of `/orgs/…/files/<path>/raw`, or `null`. A regex for it costs quadratic time on a repeated "/files/". */
function pathOfRawUrl(pathname: string): string | null {
  const at = pathname.indexOf("/files/");
  if (at === -1 || !pathname.endsWith("/raw")) return null;
  return pathname.slice(at + "/files/".length, -"/raw".length) || null;
}

export function fileRoutes(
  db: DB,
  s3: StorageAdapter,
  embeddingProvider: EmbeddingProvider | null = null,
  appUrl?: string
) {
  const router = new Hono<AppEnv>();

  // GET /orgs/:orgId/drives/:driveId/files/:path+/raw
  // Streams raw file bytes (a large file is never held in memory, see
  // `getObjectStream`) with appropriate Content-Type header plus the
  // ETag / X-Agent-FS-* headers the FUSE mount needs to drive its
  // open-time conditional GET cache.
  router.get("/:orgId/drives/:driveId/files/*", async (c) => {
    const user = c.get("user");
    const orgId = c.req.param("orgId");
    const driveIdParam = c.req.param("driveId");

    const resolved = await resolveContext(db, { userId: user.id, orgId, driveId: driveIdParam });

    // Extract the file path from the path parameter (everything between
    // /files/ and /raw, including nested directories).
    const url = new URL(c.req.url);
    const rawPath = pathOfRawUrl(url.pathname);
    if (!rawPath) {
      return c.json({ error: "VALIDATION_ERROR", message: "Invalid file path" }, 400);
    }
    // Normalize to the canonical "/path" form so DB lookups match what
    // the JSON op route stores (which always passes a leading-slash path).
    const filePath = normalizePath(decodeURIComponent(rawPath));

    const key = getS3Key(resolved.orgId, resolved.driveId, filePath);

    // The head version row puts the version and content hash in the response.
    // Read it before the bytes: a write that lands in between then pairs new
    // bytes with the old ETag, and a PUT with that ETag as `If-Match` gets 409.
    // The other order pairs old bytes with the new ETag, and that PUT
    // overwrites a version its author never saw.
    const head = await getHeadVersionRow({ db, driveId: resolved.driveId }, filePath);

    try {
      // A `Range` header costs one HEAD for the size; a plain read stays one call.
      const rangeHeader = rangeToServe(c.req);
      const read = rangeHeader === undefined ? null : await readRange(s3, key, rangeHeader, (range) => s3.getObjectStream(key, range));
      if (read?.kind === "unsatisfiable") {
        return new Response(null, { status: 416, headers: unsatisfiableHeaders(read.size) });
      }
      const ranged = read?.kind === "partial" ? read : null;
      const result = ranged ? ranged.result : await s3.getObjectStream(key);
      const contentType = withUtf8Charset(
        result.contentType || "application/octet-stream"
      );

      const headers: Record<string, string> = {
        "Content-Type": contentType,
        ...(result.size !== undefined && { "Content-Length": String(result.size) }),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeRFC5987ValueChars(
          filePath.split("/").pop() ?? "download"
        )}`,
        "Cache-Control": "private, max-age=60",
        "Accept-Ranges": "bytes",
      };
      if (ranged) headers["Content-Range"] = contentRange(ranged.range, ranged.size);

      if (head) {
        headers["ETag"] = `"${head.version}"`;
        headers["X-Agent-FS-Version"] = String(head.version);
        if (head.contentHash) {
          headers["X-Agent-FS-Content-Hash"] = head.contentHash;
        }
        if (head.createdAt) {
          headers["Last-Modified"] = new Date(head.createdAt).toUTCString();
        }
      }

      return new Response(result.body as BodyInit, {
        status: ranged ? 206 : 200,
        headers,
      });
    } catch (err: any) {
      // `NotFound` is what a HEAD (the `Range` path) throws.
      if (err?.name === "NoSuchKey" || err?.name === "NotFound" || err?.$metadata?.httpStatusCode === 404) {
        return c.json(
          { error: "NOT_FOUND", message: `File not found: ${filePath}` },
          404
        );
      }
      throw err;
    }
  });

  // PUT /orgs/:orgId/drives/:driveId/files/:path+/raw
  //
  // Binary write path used by the FUSE mount's close-time PUT. Headers:
  //   - If-Match: <version>            → expectedVersion: <version>
  //   - If-None-Match: *               → expectedVersion: 0 (create only)
  //   - X-Agent-FS-Message: <message>  → version message
  //   - X-Agent-FS-Message-Encoding: percent → the message above is
  //     percent-encoded and must be decoded before use.
  //   - X-Agent-FS-Source: <text>      → `data.source` of the file.changed webhook
  //
  // Reuses the in-process `writeRaw` helper, which enforces editor-or-better
  // drive RBAC (viewers get 403 PERMISSION_DENIED, matching the JSON `write`
  // op) and drives versioning, FTS5 indexing and embedding scheduling through
  // the existing pipeline. GET /raw above stays viewer-accessible. The body
  // is buffered up to the configured HTTP body limit — no true streaming in v1.
  router.put("/:orgId/drives/:driveId/files/*", async (c) => {
    const user = c.get("user");
    const orgId = c.req.param("orgId");
    const driveIdParam = c.req.param("driveId");

    // Reject JSON bodies — agents that hit this route by mistake should
    // see a clear error rather than have their JSON written as a blob.
    const ct = c.req.header("Content-Type") ?? "";
    if (ct.toLowerCase().startsWith("application/json")) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message:
            "PUT /raw expects a binary body; use POST /ops with op=write for JSON-encoded content",
        },
        415
      );
    }

    const resolved = await resolveContext(db, {
      userId: user.id,
      orgId,
      driveId: driveIdParam,
    });

    const url = new URL(c.req.url);
    const rawPath = pathOfRawUrl(url.pathname);
    if (!rawPath) {
      return c.json({ error: "VALIDATION_ERROR", message: "Invalid file path" }, 400);
    }
    // Normalize to the canonical "/path" form so the row created here
    // collates with rows created by the JSON ops route.
    const filePath = normalizePath(decodeURIComponent(rawPath));

    // Resolve expectedVersion from conditional headers.
    //   If-None-Match: *  →  expectedVersion: 0 ("must not exist")
    //   If-Match: <n>     →  expectedVersion: <n>
    // If neither is set, the write is unconditional.
    let expectedVersion: number | undefined;
    const ifNoneMatch = c.req.header("If-None-Match");
    const ifMatch = c.req.header("If-Match");
    if (ifNoneMatch === "*") {
      expectedVersion = 0;
    } else if (ifMatch !== undefined) {
      // Strip optional surrounding quotes (`"<n>"` from ETag echoes).
      const trimmed = ifMatch.replace(/^"|"$/g, "");
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: `If-Match must be a non-negative integer version, got: ${ifMatch}`,
          },
          400
        );
      }
      expectedVersion = parsed;
    }

    // Some clients percent-encode this header because raw fetch Headers
    // reject non-Latin-1 values (e.g. an em dash) — they flag that with
    // X-Agent-FS-Message-Encoding: percent. Only decode when that flag is
    // present: an unconditional decode can't tell "this was encoded by us"
    // from "this literally contains a percent sign" (e.g. "50% done" or a
    // client that hasn't been migrated to encode yet), and would silently
    // mangle the latter.
    const rawMessage = c.req.header("X-Agent-FS-Message");
    const messageEncoding = c.req.header("X-Agent-FS-Message-Encoding");
    let message: string | undefined;
    if (rawMessage !== undefined) {
      if (messageEncoding === "percent") {
        try {
          message = decodeURIComponent(rawMessage);
        } catch {
          message = rawMessage;
        }
      } else {
        message = rawMessage;
      }
    }

    // Read body. Hono's bodyLimit middleware already enforces the configured upload limit.
    const arrayBuffer = await c.req.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    const ctx = {
      db,
      s3,
      orgId: resolved.orgId,
      driveId: resolved.driveId,
      userId: user.id,
      embeddingProvider,
      appUrl,
      source: parseSource(c.req.header(SOURCE_HEADER)),
    };

    const result = await writeRaw(ctx, {
      path: filePath,
      bytes,
      message,
      expectedVersion,
    });

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        ETag: `"${result.version}"`,
        "X-Agent-FS-Version": String(result.version),
        ...(result.contentHash && {
          "X-Agent-FS-Content-Hash": result.contentHash,
        }),
        "X-Agent-FS-Deduped": result.deduped ? "1" : "0",
      },
    });
  });

  return router;
}
