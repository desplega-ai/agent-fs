import type { OpContext, TailParams, CatResult } from "./types.js";
import { getS3Key } from "./versioning.js";
import { normalizePath } from "./paths.js";
import { missingFileError } from "./path-kind.js";
import { textPieces } from "./mime.js";

const DEFAULT_LINES = 20;

export async function tail(
  ctx: OpContext,
  params: TailParams
): Promise<CatResult> {
  const path = normalizePath(params.path);
  const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);
  const n = params.lines ?? DEFAULT_LINES;

  // The end of the file, in pieces: the file can be larger than memory.
  const kept: { text: string; newlines: number }[] = [];
  let newlines = 0;
  let newlinesKept = 0;
  try {
    const { body } = await ctx.s3.getObjectStream(s3Key, undefined, { prompt: true });
    for await (const piece of textPieces(body)) {
      const text = piece ?? "";
      let count = 0;
      for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
      kept.push({ text, newlines: count });
      newlines += count;
      newlinesKept += count;
      // The last n lines start after newline n + 1 from the end, when the file ends with one.
      while (newlinesKept - kept[0].newlines > n) newlinesKept -= kept.shift()!.newlines;
    }
  } catch (err: any) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) {
      throw await missingFileError(ctx, path);
    }
    throw err;
  }

  const content = kept.map((piece) => piece.text).join("");
  const endsWithNewline = content.endsWith("\n");
  const lines = (endsWithNewline ? content.slice(0, -1) : content).split("\n");
  const totalLines = newlines + (endsWithNewline ? 0 : 1);

  return {
    content: lines.slice(-n).join("\n") + (endsWithNewline ? "\n" : ""),
    totalLines,
    truncated: totalLines > n,
  };
}
