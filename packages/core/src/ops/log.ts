import { eq, and, desc } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, LogParams, LogResult } from "./types.js";
import { normalizePath } from "./paths.js";
import { NotFoundError } from "../errors.js";

export async function log(
  ctx: OpContext,
  params: LogParams
): Promise<LogResult> {
  const limit = params.limit ?? 50;
  const path = normalizePath(params.path);

  const rows = await ctx.db
    .select()
    .from(schema.fileVersions)
    .where(
      and(
        eq(schema.fileVersions.path, path),
        eq(schema.fileVersions.driveId, ctx.driveId)
      )
    )
    .orderBy(desc(schema.fileVersions.version))
    .limit(limit)
    .all();

  if (rows.length === 0) {
    throw new NotFoundError(`File not found: ${path}`, { path });
  }

  return {
    versions: rows.map((r) => ({
      version: r.version,
      author: r.author,
      createdAt: r.createdAt,
      operation: r.operation,
      message: r.message ?? undefined,
      diffSummary: r.diffSummary ?? undefined,
      size: r.size ?? undefined,
    })),
  };
}
