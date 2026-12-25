// Snippets are HTML fragments: document text is escaped and the only markup is
// the <b></b> around matches, so a client can render them as HTML. Matches are
// first marked with control characters (FTS5 snippet() cannot escape), then
// the text is escaped and the marks become tags.
export const MARK_OPEN = "\u0002";
export const MARK_CLOSE = "\u0003";
export const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Document text as an HTML-safe snippet with no highlight. */
export function escapeSnippetText(text: string): string {
  return text.replace(/[&<>"'\u0002\u0003]/g, (ch) => HTML_ESCAPES[ch] ?? "");
}

export function markedToHtml(marked: string): string {
  return marked
    .replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch])
    .replaceAll(MARK_OPEN, "<b>")
    .replaceAll(MARK_CLOSE, "</b>");
}

export const SNIPPET_BEFORE = 60;
export const SNIPPET_AFTER = 180;

/** A window of `content` around the first match of a term of `pattern`, HTML-escaped, matches in <b>. */
export function plainSnippet(content: string, pattern: string): string {
  const terms = queryTerms(pattern);
  const match = terms.length > 0 ? termRegex(terms, "iu").exec(content) : null;
  const at = match?.index ?? 0;

  let start = Math.max(0, at - SNIPPET_BEFORE);
  if (start > 0) {
    const space = content.indexOf(" ", start);
    if (space !== -1 && space < at) start = space + 1;
  }
  let end = Math.min(content.length, at + SNIPPET_AFTER);
  if (end < content.length) {
    const space = content.lastIndexOf(" ", end);
    if (space > at) end = space;
  }

  let text = content.slice(start, end).replace(/[\u0002\u0003]/g, "");
  if (terms.length > 0) text = text.replace(termRegex(terms, "giu"), `${MARK_OPEN}$&${MARK_CLOSE}`);
  return (start > 0 ? "..." : "") + markedToHtml(text) + (end < content.length ? "..." : "");
}

/**
 * Highlighting uses at most this many distinct terms. Regex cost grows faster
 * than linearly with the number of alternatives, so a query with thousands of
 * terms would take seconds per large document. Terms past the limit still
 * match in FTS5; they are only left out of the snippet window and highlight.
 */
export const MAX_SNIPPET_TERMS = 32;

/** Bare, distinct terms of an FTS5 query: no operators, column filters or quotes. A trailing `*` marks a prefix. */
function queryTerms(pattern: string): { text: string; prefix: boolean }[] {
  const terms: { text: string; prefix: boolean }[] = [];
  const seen = new Set<string>();
  // A `{` without its `}:` is matched too, up to the next `}`. Otherwise the scan
  // restarts at every later `{`, which is quadratic on a pattern with many of them.
  const stripped = pattern.replace(/\{[^}]*(\}\s*:)?|\b\w+\s*:/g, (match, close) =>
    match[0] === "{" && !close ? match.replace(/\b\w+\s*:/g, " ") : " "
  );
  for (const m of stripped.matchAll(/[\p{L}\p{N}]+(\*)?/gu)) {
    const text = m[0].replace(/\*$/, "");
    if (["AND", "OR", "NOT", "NEAR"].includes(text)) continue;
    const prefix = m[1] === "*";
    const key = `${text.toLowerCase()}${prefix ? "*" : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push({ text, prefix });
    if (terms.length === MAX_SNIPPET_TERMS) break;
  }
  return terms;
}

function termRegex(terms: { text: string; prefix: boolean }[], flags: string): RegExp {
  const alternatives = terms.map((t) => (t.prefix ? `${t.text}[\\p{L}\\p{N}]*` : t.text));
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}])`, flags);
}
