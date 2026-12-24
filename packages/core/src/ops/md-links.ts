import { and, eq, gte, lt, or } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { OpContext, WriteLinkWarning } from "./types.js";

/**
 * Upper bound on distinct drive targets checked per write. Each costs one
 * indexed lookup; past this the rest go unchecked rather than slow the write.
 */
export const MAX_LINK_TARGETS = 50;

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Raw link and image destinations in a markdown document: inline
 * `[text](dest)` / `![alt](dest)`, reference definitions `[label]: dest`, and
 * HTML `<img src>`. Fenced code blocks, inline code spans and HTML comments
 * are skipped, so documented or commented-out syntax is not mistaken for a
 * real link.
 */
export function extractMarkdownLinkTargets(markdown: string): string[] {
  const text = stripCode(markdown);
  const targets: string[] = [];
  // Every pattern must stay linear on untrusted input: no unbounded scan may
  // restart from each of many openers that never close.
  const patterns = [
    /\]\(\s*(?:<([^<>\n]*)>|([^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*))/g,
    /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:<([^>\n]*)>|(\S+))/gm,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const target = (match[1] ?? match[2] ?? "").trim();
      if (target) targets.push(target);
    }
  }
  // Match the whole tag first, then look for src inside it, so tags never overlap.
  for (const tag of text.matchAll(/<img\b[^>]*/gi)) {
    const target = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag[0])?.[1].trim();
    if (target) targets.push(target);
  }
  return targets;
}

function isOutsideDrive(target: string): boolean {
  return target.startsWith("#") || target.startsWith("//") || SCHEME.test(target);
}

/**
 * The drive path a link target points at, resolved the way the live viewer
 * does: against the markdown file's own folder, with a leading `/` meaning the
 * drive root. Null for targets that never name a drive file: any URL scheme
 * (`https:`, `mailto:`, `data:`), protocol-relative `//host`, and pure
 * `#anchor` links.
 */
export function resolveLinkTarget(docPath: string, target: string): string | null {
  if (isOutsideDrive(target)) return null;
  const bare = safeDecode(target.split("#")[0].split("?")[0]);
  if (bare === "") return null;
  const base = bare.startsWith("/") ? [] : docPath.split("/").slice(0, -1);
  const resolved: string[] = [];
  for (const segment of [...base, ...bare.split("/")]) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  return "/" + resolved.join("/");
}

/**
 * Links in a markdown document whose target is not in the drive at write
 * time. A target counts as present when a live file sits at the path or under
 * it as a folder. Never throws: a failed check only drops the warning.
 */
export async function findMissingLinkTargets(
  ctx: OpContext,
  docPath: string,
  markdown: string
): Promise<WriteLinkWarning[]> {
  const byPath = new Map<string, string>();
  const seen = new Set<string>();
  for (const link of extractMarkdownLinkTargets(markdown)) {
    // The anchor and the query never change the file, so resolve the rest once:
    // a decode that fails throws, and a document can repeat it 500,000 times.
    if (isOutsideDrive(link)) continue;
    const target = link.split("#", 1)[0].split("?", 1)[0];
    if (seen.has(target)) continue;
    seen.add(target);
    const resolvedPath = resolveLinkTarget(docPath, link);
    if (resolvedPath === null || resolvedPath === "/" || byPath.has(resolvedPath)) continue;
    if (byPath.size >= MAX_LINK_TARGETS) break;
    byPath.set(resolvedPath, link);
  }

  const warnings: WriteLinkWarning[] = [];
  for (const [resolvedPath, link] of byPath) {
    try {
      if (!await pathExists(ctx, resolvedPath)) {
        warnings.push({
          link,
          resolvedPath,
          message: `Link target not found at write time: ${link} resolves to ${resolvedPath}`,
        });
      }
    } catch {
      // Best effort: the write already succeeded.
    }
  }
  return warnings;
}

async function pathExists(ctx: OpContext, path: string): Promise<boolean> {
  const { files } = schema;
  const row = await ctx.db
    .select({ path: files.path })
    .from(files)
    .where(
      and(
        eq(files.driveId, ctx.driveId),
        eq(files.isDeleted, false),
        // Exact file, or any file under `path/` (`0` sorts right after `/`).
        or(eq(files.path, path), and(gte(files.path, path + "/"), lt(files.path, path + "0")))
      )
    )
    .limit(1)
    .get();
  return row !== undefined;
}

function stripCode(markdown: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (open) {
        fence = open[1];
        continue;
      }
      kept.push(line);
    } else if (open && open[1][0] === fence[0] && open[1].length >= fence.length && line.trim() === open[1]) {
      fence = null;
    }
  }
  // Comments are stripped last, so a `<!--` inside code (already removed
  // above) cannot start a comment that swallows real links after it.
  return stripHtmlComments(stripInlineCode(kept.join("\n")));
}

/**
 * Drops HTML comments: `<!--` through the next `-->`, or to the end of the
 * document when unclosed, as in a browser. Linear time via `indexOf`, like
 * `stripInlineCode`. Newlines inside a comment are kept so the lines around
 * it never merge.
 */
function stripHtmlComments(text: string): string {
  const kept: string[] = [];
  let cursor = 0;
  // The next line break at or after `start`, kept between comments: searching
  // again for each comment is quadratic when many comments share one line.
  let newline = text.indexOf("\n");
  for (let start = text.indexOf("<!--"); start !== -1; start = text.indexOf("<!--", cursor)) {
    kept.push(text.slice(cursor, start));
    // `<!-->` and `<!--->` are complete (empty) comments in HTML.
    let end: number;
    if (text.startsWith("<!-->", start)) {
      end = start + 5;
    } else if (text.startsWith("<!--->", start)) {
      end = start + 6;
    } else {
      const close = text.indexOf("-->", start + 4);
      end = close === -1 ? text.length : close + 3;
    }
    if (newline !== -1 && newline < start) newline = text.indexOf("\n", start);
    for (; newline !== -1 && newline < end; newline = text.indexOf("\n", newline + 1)) {
      kept.push("\n");
    }
    cursor = end;
  }
  kept.push(text.slice(cursor));
  return kept.join("");
}

/**
 * Drops inline code spans: a backtick run through the next run of the same
 * length. Linear time; a backreference regex is quadratic on unclosed runs.
 */
function stripInlineCode(text: string): string {
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = text.indexOf("`"); i !== -1; i = text.indexOf("`", ends[ends.length - 1])) {
    let end = i + 1;
    while (text.charCodeAt(end) === 96) end++;
    starts.push(i);
    ends.push(end);
  }
  const nextSameLength = new Int32Array(starts.length);
  const laterByLength: number[] = [];
  for (let i = starts.length - 1; i >= 0; i--) {
    const length = ends[i] - starts[i];
    nextSameLength[i] = laterByLength[length] ?? -1;
    laterByLength[length] = i;
  }
  const kept: string[] = [];
  let cursor = 0;
  for (let i = 0; i < starts.length; i++) {
    const close = nextSameLength[i];
    if (close === -1) continue;
    kept.push(text.slice(cursor, starts[i]));
    cursor = ends[close];
    i = close;
  }
  kept.push(text.slice(cursor));
  return kept.join("");
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
