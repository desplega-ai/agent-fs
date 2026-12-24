import type { OpContext, CatParams, CatResult } from "./types.js";
import { getS3Key } from "./versioning.js";
import { ValidationError } from "../errors.js";
import { detectMimeType, indexableTextPieces } from "./mime.js";
import { normalizePath } from "./paths.js";
import { missingFileError } from "./path-kind.js";

const DEFAULT_LIMIT = 200;

export async function cat(
  ctx: OpContext,
  params: CatParams
): Promise<CatResult> {
  const path = normalizePath(params.path);
  const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);
  const offset = params.offset ?? 0;
  const end = offset + (params.limit ?? DEFAULT_LIMIT);

  try {
    const { body, contentType } = await ctx.s3.getObjectStream(s3Key, undefined, { prompt: true });

    // Only the asked lines are kept: the file can be larger than memory.
    let content = "";
    let newlines = 0;
    let endsWithNewline = false;
    for await (const text of indexableTextPieces(body, contentType ?? detectMimeType(path))) {
      if (text === null) {
        throw new ValidationError(
          `File is not readable as text: ${path}`,
          {
            field: "path",
            suggestion: "Use `agent-fs download` or `agent-fs signed-url` for binary files",
          }
        );
      }
      if (text === "") continue;
      endsWithNewline = text.endsWith("\n");
      let from = newlines >= offset && newlines < end ? 0 : -1;
      for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
        newlines++;
        if (newlines === offset) from = at + 1;
        if (newlines === end) {
          content += text.slice(from, at + 1);
          from = -1;
        }
      }
      if (from !== -1) content += text.slice(from);
    }

    const totalLines = newlines + (endsWithNewline ? 0 : 1);
    const truncated = end < totalLines;
    return {
      // The newline after the last asked line is part of the answer only at the end of the file.
      content: truncated ? content.slice(0, -1) : content,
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
