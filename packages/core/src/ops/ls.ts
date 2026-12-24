import type { OpContext, LsParams, LsResult } from "./types.js";
import { listFolder } from "./live-files.js";
import { normalizePrefix } from "./paths.js";

export async function ls(
  ctx: OpContext,
  params: LsParams
): Promise<LsResult> {
  const prefix = normalizePrefix(params.path ?? "/");
  const { folders, files } = await listFolder(ctx, prefix);
  return {
    entries: [
      ...folders.map((name) => ({ name, type: "directory" as const, size: 0 })),
      ...files.map(({ path, ...file }) => ({ name: path.slice(prefix.length), type: "file" as const, ...file })),
    ],
  };
}
