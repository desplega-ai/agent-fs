import { eq, and } from "drizzle-orm";
import { diffArrays } from "diff";
import { schema } from "../db/index.js";
import type { OpContext, DiffParams, DiffResult, DiffChange } from "./types.js";
import { getS3Key } from "./versioning.js";
import { NotFoundError } from "../errors.js";
import { normalizePath } from "./paths.js";

/** Unchanged lines kept before and after each change. */
const CONTEXT_LINES = 4;

/** Lines with their "\n"; only the last one can lack it. */
const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** The shortest line diff: every changed line, and the unchanged ones around it. */
function lineChanges(text1: string, text2: string): DiffChange[] {
  const before = splitLines(text1);
  const after = splitLines(text2);
  // The search blocks the event loop and its cost grows with the square of the
  // differences. A line that only one version has can match nothing, so it stays
  // out of the search: the result is as short, and a rewritten file is cheap.
  const inBefore = new Set(before);
  const inAfter = new Set(after);
  const sharedBefore = [...before.keys()].filter((i) => inAfter.has(before[i]));
  const sharedAfter = [...after.keys()].filter((i) => inBefore.has(after[i]));
  const parts = diffArrays(sharedBefore.map((i) => before[i]), sharedAfter.map((i) => after[i]));

  const matches: Array<[number, number]> = [];
  let b = 0;
  let a = 0;
  for (const part of parts) {
    if (part.removed) b += part.value.length;
    else if (part.added) a += part.value.length;
    else for (const _ of part.value) matches.push([sharedBefore[b++], sharedAfter[a++]]);
  }
  matches.push([before.length, after.length]);

  const changes: DiffChange[] = [];
  const push = (type: DiffChange["type"], line: string, at: Pick<DiffChange, "oldLine" | "newLine">) => {
    changes.push({ type, content: line.endsWith("\n") ? line.slice(0, -1) : line, ...at });
    // Not a content line, so it has no line numbers.
    if (!line.endsWith("\n")) changes.push({ type: "context", content: " No newline at end of file" });
  };
  let oldLine = 1;
  let newLine = 1;
  let changed = false;
  let same: number[] = []; // old line numbers since the last change
  const pushContext = (keep: (index: number) => boolean) => {
    const shift = newLine - oldLine;
    same.forEach((n, index) => {
      if (keep(index)) push("context", before[n - 1], { oldLine: n, newLine: n + shift });
    });
    same = [];
  };
  for (const [oldIndex, newIndex] of matches) {
    if (oldLine <= oldIndex || newLine <= newIndex) {
      const last = same.length - CONTEXT_LINES;
      pushContext((index) => index >= last || (changed && index < CONTEXT_LINES));
      changed = true;
      while (oldLine <= oldIndex) push("remove", before[oldLine - 1], { oldLine: oldLine++ });
      while (newLine <= newIndex) push("add", after[newLine - 1], { newLine: newLine++ });
    }
    if (oldIndex < before.length) {
      same.push(oldLine++);
      newLine++;
    }
  }
  if (changed) pushContext((index) => index < CONTEXT_LINES);
  return changes;
}

export async function diff(
  ctx: OpContext,
  params: DiffParams
): Promise<DiffResult> {
  const path = normalizePath(params.path);
  // Get version records
  const v1Record = await ctx.db
    .select()
    .from(schema.fileVersions)
    .where(
      and(
        eq(schema.fileVersions.path, path),
        eq(schema.fileVersions.driveId, ctx.driveId),
        eq(schema.fileVersions.version, params.v1)
      )
    )
    .get();

  const v2Record = await ctx.db
    .select()
    .from(schema.fileVersions)
    .where(
      and(
        eq(schema.fileVersions.path, path),
        eq(schema.fileVersions.driveId, ctx.driveId),
        eq(schema.fileVersions.version, params.v2)
      )
    )
    .get();

  if (!v1Record || !v2Record) {
    throw new NotFoundError(
      `Version ${!v1Record ? params.v1 : params.v2} not found for ${path}`,
      { path }
    );
  }

  // If the backend supports versioning AND both versions have version handles,
  // fetch and diff the actual content. Unlike `revert` (which hard-throws
  // UnsupportedOperation), historical `diff` degrades gracefully: a backend
  // without versioning skips the doomed version-handle fetch and falls back to
  // the stored `diffSummary` below — it must never throw UnsupportedOperation.
  if (ctx.s3.capabilities.versioning && v1Record.s3VersionId && v2Record.s3VersionId) {
    const s3Key = getS3Key(ctx.orgId, ctx.driveId, path);

    try {
      const [content1, content2] = await Promise.all([
        ctx.s3.getObject(s3Key, v1Record.s3VersionId),
        ctx.s3.getObject(s3Key, v2Record.s3VersionId),
      ]);

      const text1 = new TextDecoder().decode(content1.body);
      const text2 = new TextDecoder().decode(content2.body);

      return { changes: lineChanges(text1, text2), source: "content" };
    } catch (err) {
      console.warn(`[diff] S3 content fetch failed for ${path}, falling back to diffSummary:`, err);
    }
  }

  // Fallback: use stored diffSummary. The versions were not compared, so the
  // result says so via `source`: `write` stores no summary, and an empty
  // `changes` here must not read as "identical".
  const changes: DiffChange[] = [];
  if (v2Record.diffSummary) {
    try {
      const summary = JSON.parse(v2Record.diffSummary);
      if (summary.old) changes.push({ type: "remove", content: summary.old });
      if (summary.new) changes.push({ type: "add", content: summary.new });
    } catch {
      changes.push({ type: "context", content: v2Record.diffSummary });
    }
  }

  return { changes, source: changes.length > 0 ? "summary" : "none" };
}
