import { Hono } from "hono";
import { dispatchOp, parseSource, resolveContext, SOURCE_HEADER } from "@/core";
import type { DB, StorageAdapter, EmbeddingProvider } from "@/core";
import type { AppEnv } from "../types.js";
import { resolveApiUrl } from "../public-url.js";

export function opsRoutes(db: DB, s3: StorageAdapter, embeddingProvider: EmbeddingProvider | null = null, appUrl?: string, publicUrl?: string) {
  const router = new Hono<AppEnv>();

  router.post("/:orgId/ops", async (c) => {
    const user = c.get("user");
    const orgId = c.req.param("orgId");
    // Only a parse failure is the client's fault; rethrow the rest so bodyLimit
    // still answers 413 for an oversized chunked body.
    const body = await c.req.json().catch((err) => {
      if (err instanceof SyntaxError) return null;
      throw err;
    });
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        { error: "VALIDATION_ERROR", message: "Request body must be a JSON object with an op field" },
        400
      );
    }
    const { op, ...params } = body;

    if (!op) {
      return c.json(
        { error: "VALIDATION_ERROR", message: "op is required in request body" },
        400
      );
    }

    const driveId = params.driveId || params.drive_id;
    delete params.driveId;
    delete params.drive_id;

    const resolved = await resolveContext(db, { userId: user.id, orgId, driveId });

    // RBAC is enforced inside dispatchOp — no need to check here
    const ctx = {
      signal: c.req.raw.signal,
      db,
      s3,
      orgId: resolved.orgId,
      driveId: resolved.driveId,
      userId: user.id,
      embeddingProvider,
      appUrl,
      apiUrl: resolveApiUrl(c, publicUrl),
      apiUrlSource: publicUrl ? ("configured" as const) : ("request" as const),
      source: parseSource(c.req.header(SOURCE_HEADER)),
    };

    // upload-finish streams the whole object back to hash it, silent for longer
    // than Bun's 60 s idle timeout on a multi-GB file; lift it for this request.
    if (op === "upload-finish") {
      (c.env as { timeout?: (req: Request, seconds: number) => void } | undefined)?.timeout?.(c.req.raw, 0);
    }
    try {
      const result = await dispatchOp(ctx, op, params);
      return c.json(result as any);
    } catch (error) {
      // The reason of the signal means the op stopped because its client left.
      if (ctx.signal.aborted && error === ctx.signal.reason) {
        return new Response(null, { status: 499 });
      }
      throw error;
    }
  });

  return router;
}
