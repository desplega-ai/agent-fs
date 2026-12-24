import { eq, and, or, isNull, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext } from "./types.js";
import { getS3Key } from "./versioning.js";
import { indexFileEmbeddings, readCurrentVersion } from "../search/pipeline.js";
import { indexFile } from "../search/fts.js";
import { readForSearch } from "./read-for-search.js";
import { clearSearchData } from "./search-index.js";
import { readHtmlUnderUploadCap } from "../search/embedding-migration.js";
import { extractIndexableText, detectMimeType, isHtmlMimeType } from "./mime.js";
import { likePrefix, normalizePath, normalizePrefix } from "./paths.js";
import { queueImageEmbeddings } from "../search/image-embedding.js";

export interface ReindexParams {
  path?: string;
}

export interface ReindexResult {
  reindexed: number;
  failed: number;
  skipped: number;
}

export async function reindex(
  ctx: OpContext,
  params: ReindexParams
): Promise<ReindexResult> {
  const fileConditions = [
    eq(schema.files.driveId, ctx.driveId),
    eq(schema.files.isDeleted, false),
  ];

  if (params.path) {
    const prefix = normalizePrefix(params.path);
    // The path can name one file or a folder.
    fileConditions.push(sql`(${schema.files.path} = ${normalizePath(params.path)} OR ${schema.files.path} LIKE ${likePrefix(prefix)} ESCAPE '\\')`);
  }

  if (ctx.embeddingProvider?.supportsMime?.("image/png")) {
    ctx.db.update(schema.files).set({ imageEmbeddingStatus: "pending" })
      .where(and(...fileConditions, eq(schema.files.imageEmbeddingStatus, "failed"))).run();
    queueImageEmbeddings(ctx);
  }

  const files = ctx.db
    .select({ path: schema.files.path, version: schema.files.currentVersionId, contentType: schema.files.contentType })
    .from(schema.files)
    .where(and(...fileConditions, or(
      eq(schema.files.embeddingStatus, "failed"),
      isNull(schema.files.embeddingStatus),
      eq(schema.files.embeddingStatus, "pending"),
    )))
    .all();

  let reindexed = 0;
  let failed = 0;
  let skipped = 0;

  const BATCH_SIZE = 3;

  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(async (file) => {
        const s3Key = getS3Key(ctx.orgId, ctx.driveId, file.path);
        const version = file.version ?? null;
        const read = () => readForSearch(ctx.s3, s3Key);
        // An HTML page over the raw upload cap is not read: it leaves search, as after upload-finish.
        const result = isHtmlMimeType(file.contentType ?? detectMimeType(file.path))
          ? await readHtmlUnderUploadCap(ctx.db, { driveId: ctx.driveId, path: file.path, version }, read)
          : await read();
        // A write landed during the read: its own indexing owns the file.
        if (readCurrentVersion(ctx.db, { path: file.path, driveId: ctx.driveId }) !== version) {
          return "skipped" as const;
        }
        if (result === null) {
          clearSearchData(ctx, file.path, "text");
          return "skipped" as const;
        }
        const extracted = result.body && await extractIndexableText(result.body, result.contentType);
        if (readCurrentVersion(ctx.db, { path: file.path, driveId: ctx.driveId }) !== version) {
          return "skipped" as const;
        }
        if (extracted === null) {
          clearSearchData(ctx, file.path, "text");
          return "skipped" as const;
        }

        // Re-index FTS5
        indexFile(ctx.db, { path: file.path, driveId: ctx.driveId, content: extracted.text });

        // Re-index embeddings if provider available
        if (ctx.embeddingProvider) {
          const outcome = await indexFileEmbeddings(ctx.db, ctx.embeddingProvider, {
            path: file.path,
            driveId: ctx.driveId,
            content: extracted.text,
            pageStarts: extracted.pageStarts,
            version,
          });
          return outcome === "indexed" ? ("reindexed" as const) : ("skipped" as const);
        }
        return "skipped" as const;
      })
    );

    for (const r of results) {
      if (r.status === "fulfilled") {
        if (r.value === "reindexed") reindexed++;
        else skipped++;
      } else {
        console.error("Reindex failed:", r.reason);
        failed++;
      }
    }
  }

  return { reindexed, failed, skipped };
}
