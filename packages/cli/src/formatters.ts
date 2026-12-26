/**
 * Pretty-print formatters for CLI output.
 * Each op has a formatter that takes the result object and returns a human-friendly string.
 * MCP always returns JSON — these formatters are CLI-only.
 */

import { stdio } from "./stdio.js";

// --- Helpers ---

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatDate(d: string | Date | undefined): string {
  if (!d) return "-";
  const date = typeof d === "string" ? new Date(d) : d;
  if (isNaN(date.getTime())) return String(d);
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z");
}

function padRight(s: string, len: number): string {
  return s.length >= len ? s : s + " ".repeat(len - s.length);
}

function padLeft(s: string, len: number): string {
  return s.length >= len ? s : " ".repeat(len - s.length) + s;
}

// --- Per-op formatters ---

function formatLs(result: any): string {
  const entries: any[] = result.entries ?? [];
  if (entries.length === 0) return "(empty directory)";

  // Compute column widths
  const nameW = Math.max(4, ...entries.map((e: any) => String(e.name).length));
  const typeW = Math.max(4, ...entries.map((e: any) => String(e.type).length));
  const sizeW = Math.max(4, ...entries.map((e: any) => formatSize(e.size ?? 0).length));

  const header =
    padRight("NAME", nameW) +
    "  " +
    padRight("TYPE", typeW) +
    "  " +
    padLeft("SIZE", sizeW) +
    "  " +
    "MODIFIED";

  const lines = entries.map((e: any) =>
    padRight(e.name, nameW) +
    "  " +
    padRight(e.type, typeW) +
    "  " +
    padLeft(formatSize(e.size ?? 0), sizeW) +
    "  " +
    formatDate(e.modifiedAt)
  );

  return [header, ...lines].join("\n");
}

function formatCat(result: any): string {
  const content: string = result.content ?? "";
  const lines = content.split("\n");
  // Remove trailing empty line from split if content ends with newline
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const offset = result.offset ?? 1;
  const width = String(offset + lines.length - 1).length;
  return lines
    .map((line: string, i: number) => `${padLeft(String(offset + i), width)}  ${line}`)
    .join("\n");
}

function formatStat(result: any): string {
  const pairs: [string, string][] = [
    ["Path", result.path ?? "-"],
    ["Size", formatSize(result.size ?? 0)],
    ["Content-Type", result.contentType ?? "-"],
    ["Author", result.author ?? "-"],
    ["Version", result.currentVersion != null ? String(result.currentVersion) : "-"],
    ["Created", formatDate(result.createdAt)],
    ["Modified", formatDate(result.modifiedAt)],
    ["Deleted", result.isDeleted ? "yes" : "no"],
  ];
  if (result.embeddingStatus) {
    pairs.push(["Embedding", result.embeddingStatus]);
  }
  if (result.appUrl) {
    pairs.push(["App URL", result.appUrl]);
  }
  const labelW = Math.max(...pairs.map(([k]) => k.length));
  return pairs.map(([k, v]) => `${padRight(k + ":", labelW + 1)}  ${v}`).join("\n");
}

function formatLog(result: any): string {
  const versions: any[] = result.versions ?? [];
  if (versions.length === 0) return "(no version history)";

  return versions
    .map((v: any) => {
      const parts = [`v${v.version}  ${formatDate(v.createdAt)}  ${v.author ?? "-"}  [${v.operation}]`];
      if (v.message) parts.push(`  ${v.message}`);
      if (v.diffSummary) parts.push(`  ${v.diffSummary}`);
      return parts.join("\n");
    })
    .join("\n\n");
}

function formatWrite(result: any): string {
  return `\u2713 wrote ${result.path} (v${result.version}, ${formatSize(result.size ?? 0)})`;
}

function formatEdit(result: any): string {
  return `\u2713 edited ${result.path} (v${result.version}, ${result.changes} change${result.changes !== 1 ? "s" : ""})`;
}

function formatAppend(result: any): string {
  return `\u2713 appended (v${result.version}, ${formatSize(result.size ?? 0)})`;
}

function formatRm(result: any): string {
  return result.deleted
    ? `\u2713 deleted ${result.path}`
    : `(not found: ${result.path})`;
}

function formatMv(result: any): string {
  return `\u2713 moved ${result.from} -> ${result.to} (v${result.version})`;
}

function formatCp(result: any): string {
  return `\u2713 copied ${result.from} -> ${result.to} (v${result.version})`;
}

function formatTree(result: any): string {
  const tree: any[] = result.tree ?? [];
  if (tree.length === 0) return "(empty)";

  const lines: string[] = [];

  function walk(entries: any[], prefix: string) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const isLast = i === entries.length - 1;
      const connector = isLast ? "\u2514\u2500\u2500 " : "\u251C\u2500\u2500 ";
      const suffix = entry.type === "directory" ? "/" : "";
      lines.push(`${prefix}${connector}${entry.name}${suffix}`);
      if (entry.children && entry.children.length > 0) {
        const childPrefix = prefix + (isLast ? "    " : "\u2502   ");
        walk(entry.children, childPrefix);
      }
    }
  }

  walk(tree, "");
  return lines.join("\n");
}

function formatGrep(result: any): string {
  const matches: any[] = result.matches ?? [];
  if (matches.length === 0) return "(no matches)";

  return matches
    .map((m: any) => `${m.path}:${m.lineNumber}: ${m.content}`)
    .join("\n");
}

function formatFts(result: any): string {
  const matches: any[] = result.matches ?? [];
  if (matches.length === 0) {
    return result.hint ? `(no matches) ${result.hint}` : "(no matches)";
  }

  const lines = matches.map(
    (m: any) => `${m.path} (rank: ${typeof m.rank === "number" ? m.rank.toFixed(2) : m.rank})\n  ${m.snippet}`
  );
  if (result.hint) lines.push(`\nhint: ${result.hint}`);
  return lines.join("\n\n");
}

function formatSearch(result: any): string {
  const results: any[] = result.results ?? [];
  if (results.length === 0) return "(no results)";

  return results
    .map(
      (r: any) =>
        `${r.path} (score: ${typeof r.score === "number" ? r.score.toFixed(3) : r.score})` +
        (r.page != null ? ` [page ${r.page}]` : "") +
        (r.author ? `  by ${r.author}` : "") +
        `\n  ${r.snippet}`
    )
    .join("\n\n");
}

function formatGlob(result: any): string {
  const matches: any[] = result.matches ?? [];
  if (matches.length === 0) return "(no matches)";

  return matches
    .map((m: any) => `${m.path}  ${formatSize(m.size ?? 0)}  ${formatDate(m.modifiedAt)}`)
    .join("\n");
}

function formatFind(result: any): string {
  const out = formatGlob(result);
  const shown = result.matches?.length ?? 0;
  return result.total > shown ? `${out}\n(showing ${shown} of ${result.total}, use --limit for more)` : out;
}

function formatDiff(result: any): string {
  const changes: any[] = result.changes ?? [];
  if (changes.length === 0) return "(no changes)";

  return changes
    .map((c: any) => {
      const prefix = c.type === "add" ? "+" : c.type === "remove" ? "-" : " ";
      const lineNum = c.lineNumber != null ? `${c.lineNumber}: ` : "";
      return `${prefix} ${lineNum}${c.content}`;
    })
    .join("\n");
}

/**
 * stderr warning for a diff whose versions were not compared line by line, or
 * null when they were. An empty change list from the summary fallback looks
 * exactly like two identical versions, so the CLI must say which it is.
 */
export function diffSourceWarning(result: any): string | null {
  switch (result?.source) {
    case "content":
      return null;
    case "summary":
      return "warning: versions were not compared; changes come from the stored edit summary only (storage backend has no usable object versions)";
    case "none":
      return "warning: versions were not compared and no stored summary exists; empty changes do NOT mean the versions are identical (storage backend has no usable object versions)";
    default:
      // Older server without `source`: an empty result is ambiguous.
      if ((result?.changes ?? []).length === 0) {
        return "warning: server did not report whether the versions were compared; empty changes may mean they were not";
      }
      return null;
  }
}

/**
 * stderr lines for a write whose markdown links point at paths missing from
 * the drive. The write itself succeeded; this only flags likely broken links.
 */
export function writeLinkWarnings(result: any): string[] {
  if (!Array.isArray(result?.warnings)) return [];
  return result.warnings.map(
    (w: any) => `warning: link not found at write time: ${w.link} -> ${w.resolvedPath}`
  );
}

function formatTail(result: any): string {
  // tail returns CatResult, same format as cat
  return formatCat(result);
}

function formatRevert(result: any): string {
  return `\u2713 reverted to v${result.revertedTo} (new version: v${result.version})`;
}

function formatRecent(result: any): string {
  const entries: any[] = result.entries ?? [];
  if (entries.length === 0) return "(no recent activity)";

  return entries
    .map(
      (e: any) =>
        `${e.path}  v${e.version}  ${formatDate(e.createdAt)}  ${e.author ?? "-"}  [${e.operation}]` +
        (e.message ? `\n  ${e.message}` : "")
    )
    .join("\n\n");
}

function formatReindex(result: any): string {
  const parts: string[] = [];
  parts.push(`reindexed: ${result.reindexed ?? 0}`);
  if (result.failed) parts.push(`failed: ${result.failed}`);
  if (result.skipped) parts.push(`skipped: ${result.skipped}`);
  return parts.join(", ");
}

const SQL_CELL_MAX = 80;

function formatSqlCell(v: unknown): string {
  let s: string;
  if (v === null || v === undefined) s = "NULL";
  else if (typeof v === "object") s = JSON.stringify(v);
  else s = String(v);
  s = s.replace(/\s+/g, " ");
  return s.length > SQL_CELL_MAX ? s.slice(0, SQL_CELL_MAX - 1) + "…" : s;
}

function formatSql(result: any): string {
  const columns: any[] = result.columns ?? [];
  const rows: any[] = result.rows ?? [];

  const lines: string[] = [];
  if (columns.length > 0) {
    const names = columns.map((c: any) => String(c.name));
    const cells = rows.map((row: any) => names.map((n) => formatSqlCell(row[n])));
    const widths = names.map((n, i) =>
      Math.max(n.length, ...cells.map((r) => r[i].length))
    );
    lines.push(names.map((n, i) => padRight(n, widths[i])).join("  "));
    lines.push(widths.map((w) => "-".repeat(w)).join("  "));
    for (const row of cells) {
      lines.push(row.map((c, i) => padRight(c, widths[i])).join("  "));
    }
  }

  let footer = `${result.rowCount ?? rows.length} row${rows.length !== 1 ? "s" : ""}`;
  if (result.elapsedMs != null) footer += ` in ${result.elapsedMs}ms`;
  if (result.truncated) footer += " (truncated — raise --max-rows to fetch more)";
  if (lines.length > 0) lines.push("");
  lines.push(footer);
  return lines.join("\n");
}

function formatSignedUrl(result: any): string {
  let out = `${result.url}\n\nExpires: ${formatDate(result.expiresAt)} (${result.expiresIn}s)`;
  if (result.appUrl) out += `\nApp:     ${result.appUrl}`;
  return out;
}

function formatShareExpiry(result: any): string {
  return result.expiresAt === null
    ? "never (no time limit)"
    : `${formatDate(result.expiresAt)} (${result.expiresIn}s)`;
}

function formatShareCreate(result: any): string {
  if (result.kind === "site") {
    // Site shares (a folder) have no view limit, so there is no Views line.
    let out = `Site: ${result.url}\n\nExpires: ${formatShareExpiry(result)}`;
    out += `\nID:      ${result.id}  (revoke: agent-fs share-revoke ${result.id})`;
    if (result.appUrl) out += `\nApp:     ${result.appUrl}`;
    return out;
  }
  const views = result.maxViews === null || result.maxViews === undefined
    ? "unlimited"
    : result.maxViews === 1 ? "one-off (1 view)" : `up to ${result.maxViews}`;
  let out = `${result.url}\n\nExpires: ${formatShareExpiry(result)}\nViews:   ${views}`;
  if (result.password) {
    out += `\nPassword: ${result.password}  (shown once)`;
    out += `\n         Send it through a different channel than the link, never in the same message.`;
  } else if (result.protected) {
    out += `\nPassword: set (not shown)`;
  }
  out += `\nID:      ${result.id}  (revoke: agent-fs share-revoke ${result.id})`;
  if (result.appUrl) out += `\nApp:     ${result.appUrl}`;
  return out;
}

function formatShareRevoke(result: any): string {
  return result.revoked === 0
    ? "No active share links to revoke (already revoked)."
    : `Revoked ${result.revoked} share link${result.revoked === 1 ? "" : "s"}.`;
}

function formatDriveMembers(result: any): string {
  const members: any[] = result.members ?? [];
  if (members.length === 0) return "(no members)";

  const rows = members.map((member) => [
    member.displayName ?? "-",
    member.email,
    member.userId,
  ]);
  const headers = ["DISPLAY NAME", "EMAIL", "USER ID"];
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => String(row[index]).length))
  );
  return [headers, ...rows]
    .map((row) => row.map((cell, index) => padRight(String(cell), widths[index])).join("  "))
    .join("\n");
}

function formatFavoriteAdd(result: any): string {
  return `Starred ${result.path}${result.kind === "directory" ? "/" : ""}`;
}

function formatFavoriteRemove(result: any): string {
  return result.removed ? `Unstarred ${result.path}` : `${result.path} was not starred`;
}

function formatFavoriteList(result: any): string {
  const favorites: any[] = result.favorites ?? [];
  if (favorites.length === 0) return "(no favorites)";
  return favorites
    .map((f) => (f.kind === "directory" ? `${f.path}/` : f.path))
    .join("\n");
}

function formatShareList(result: any): string {
  const shares: any[] = result.shares ?? [];
  const note = result.visibility === "own" && result.scope !== "mine" ? "\n(only your links)" : "";
  if (shares.length === 0) return `(no share links)${note}`;

  const showDrive = result.scope === "mine";
  const showRelation = shares.some((s) => s.relation !== undefined);
  const headers = ["ID", ...(showDrive ? ["DRIVE"] : []), "PATH", "KIND", "STATUS", "PW", "EXPIRES", "VIEWS", "CREATED", "CREATOR"];
  const rows = shares.map((s) => {
    const path = s.kind === "site" && s.path !== "/" ? `${s.path}/` : s.path;
    return [
      s.id,
      ...(showDrive ? [s.drive?.name ?? s.drive?.id ?? "-"] : []),
      showRelation && s.relation === "covering" ? `${path} (covers)` : path,
      s.kind,
      s.status,
      s.protected ? "yes" : "-",
      s.expiresAt === null ? "never" : formatDate(s.expiresAt),
      s.maxViews === null || s.maxViews === undefined ? String(s.views) : `${s.views}/${s.maxViews}`,
      formatDate(s.createdAt),
      s.createdBy?.email ?? s.createdBy?.userId ?? "-",
    ];
  });
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => String(row[index]).length))
  );
  const table = [headers, ...rows]
    .map((row) => row.map((cell, index) => padRight(String(cell), widths[index])).join("  ").trimEnd())
    .join("\n");
  const total = result.total ?? shares.length;
  const footer = shares.length < total
    ? `\nShowing ${(result.offset ?? 0) + 1}-${(result.offset ?? 0) + shares.length} of ${total} (use --offset)`
    : "";
  return `${table}${footer}${note}\nRevoke one: agent-fs share-revoke <id>`;
}

// --- Formatter registry ---

const formatters: Record<string, (result: any) => string> = {
  ls: formatLs,
  cat: formatCat,
  stat: formatStat,
  log: formatLog,
  write: formatWrite,
  edit: formatEdit,
  append: formatAppend,
  rm: formatRm,
  mv: formatMv,
  cp: formatCp,
  tree: formatTree,
  grep: formatGrep,
  fts: formatFts,
  search: formatSearch,
  "vec-search": formatSearch,
  glob: formatGlob,
  find: formatFind,
  diff: formatDiff,
  tail: formatTail,
  revert: formatRevert,
  recent: formatRecent,
  reindex: formatReindex,
  sql: formatSql,
  "signed-url": formatSignedUrl,
  "share-create": formatShareCreate,
  "share-revoke": formatShareRevoke,
  "drive-members": formatDriveMembers,
  "favorite-add": formatFavoriteAdd,
  "favorite-remove": formatFavoriteRemove,
  "favorite-list": formatFavoriteList,
  "share-list": formatShareList,
};

function formatResult(opName: string, result: any): string {
  const formatter = formatters[opName];
  if (formatter) {
    return formatter(result);
  }
  // Fallback: JSON for unknown ops
  return JSON.stringify(result, null, 2);
}

/**
 * Single entry point for all CLI output.
 * If json is true, outputs raw JSON. Otherwise, uses the pretty-print formatter.
 *
 * Writes via `stdio.writeStdout` (a synchronous, retrying `writeSync` loop)
 * rather than `console.log` — see stdio.ts for why: large payloads piped
 * through a non-TTY stdout can otherwise be silently truncated.
 */
export function outputResult(opName: string, result: any, json: boolean): void {
  if (json) {
    stdio.writeStdout(JSON.stringify(result, null, 2));
  } else {
    stdio.writeStdout(formatResult(opName, result));
  }
}
