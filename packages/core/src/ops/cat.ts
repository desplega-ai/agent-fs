import type { OpContext, CatParams, CatResult } from "./types.js";
import { getS3Key } from "./versioning.js";
import { ValidationError } from "../errors.js";
import { decodeIndexableText, detectMimeType } from "./mime.js";
import { normalizePath } from "./paths.js";
import { missingFileError } from "./path-kind.js";

const DEFAULT_LIMIT = 200;

export async function cat(
  ctx: OpContext,
  params: CatParams
): Promise<CatResult> {
  const path = normalizePath(params.path);
  const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);

  let body: Uint8Array;
  try {
    const result = await ctx.s3.getObject(s3Key);
    body = result.body;
    const contentType = result.contentType ?? detectMimeType(path);
    const content = decodeIndexableText(body, contentType);
    if (content === null) {
      throw new ValidationError(
        `File is not readable as text: ${path}`,
        {
          field: "path",
          suggestion: "Use `agent-fs download` or `agent-fs signed-url` for binary files",
        }
      );
    }

    const endsWithNewline = content.endsWith("\n");
    const lines = (endsWithNewline ? content.slice(0, -1) : content).split("\n");
    const totalLines = lines.length;

    const offset = params.offset ?? 0;
    const limit = params.limit ?? DEFAULT_LIMIT;

    const sliced = lines.slice(offset, offset + limit);
    const truncated = offset + limit < totalLines;
    const reachesLastLine = sliced.length > 0 && offset + sliced.length >= totalLines;

    return {
      content: sliced.join("\n") + (endsWithNewline && reachesLastLine ? "\n" : ""),
      totalLines,
      truncated,
    };
  } catch (err: any) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) {
      throw await missingFileError(ctx, path);
    }
    throw err;
  }
}
