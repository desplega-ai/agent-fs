import { eq, and, desc, gte, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, RecentParams, RecentResult } from "./types.js";
import { likePrefix, withLeadingSlash } from "./paths.js";

export async function recent(
  ctx: OpContext,
  params: RecentParams
): Promise<RecentResult> {
  const limit = params.limit ?? 50;

  // One where() for all filters: a second call replaces the first.
  const conditions = [eq(schema.fileVersions.driveId, ctx.driveId)];
  if (params.path) {
    const prefix = withLeadingSlash(params.path);
    conditions.push(sql`${schema.fileVersions.path} LIKE ${likePrefix(prefix)} ESCAPE '\\'`);
  }
  if (params.since) conditions.push(gte(schema.fileVersions.createdAt, params.since));

  const rows = ctx.db
    .select()
    .from(schema.fileVersions)
    .where(and(...conditions))
    .orderBy(desc(schema.fileVersions.createdAt))
    .limit(limit)
    .all();

  return {
    entries: rows.map((r) => ({
      path: r.path,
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
