import { createHighlighter, type Highlighter } from "shiki"
import { createCssVariablesTheme } from "shiki/core"

// One theme made of CSS variables: both color modes style the same HTML (see
// --tk-* in src/docs/docs.css).
const theme = createCssVariablesTheme({
  name: "docs",
  variablePrefix: "--code-",
  fontStyle: false,
})

const LANGS = [
  "bash",
  "json",
  "typescript",
  "tsx",
  "javascript",
  "yaml",
  "toml",
  "ini",
  "python",
  "sql",
  "dockerfile",
  "diff",
  "html",
  "http",
] as const

const ALIASES: Record<string, (typeof LANGS)[number]> = {
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  ts: "typescript",
  js: "javascript",
  jsonc: "json",
  yml: "yaml",
  env: "ini",
  py: "python",
}

const LABELS: Record<string, string> = {
  bash: "Terminal",
  json: "JSON",
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  yaml: "YAML",
  toml: "TOML",
  ini: "Config",
  python: "Python",
  sql: "SQL",
  dockerfile: "Dockerfile",
  diff: "Diff",
  html: "HTML",
  http: "HTTP",
}

// Token colors as short classes instead of one inline style per token.
const TOKEN_CLASSES: Record<string, string> = {
  constant: "tk-c",
  string: "tk-s",
  comment: "tk-m",
  keyword: "tk-k",
  parameter: "tk-p",
  function: "tk-f",
  "string-expression": "tk-s",
  punctuation: "tk-u",
  link: "tk-l",
  inserted: "tk-i",
  deleted: "tk-d",
}

let highlighter: Promise<Highlighter> | undefined

export function languageOf(raw: string | null | undefined) {
  const name = (raw ?? "").toLowerCase()
  const lang = ALIASES[name] ?? name
  return (LANGS as readonly string[]).includes(lang) ? lang : null
}

export function labelOf(lang: string | null) {
  return (lang && LABELS[lang]) || "Text"
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/** A usage line, such as `agent-fs ls [path] [--limit <n>]`. Its brackets and bars are notation, not shell code. */
const USAGE = /^[\w-]+ [^\n"'$]*\[[-<\w][^\n"'$]*$/

function highlightUsage(line: string) {
  const parts = line.split(/(<[^>]+>|(?<!\w)--?[A-Za-z][\w-]*|[[\]|])/)
  const html = parts.map((part, index) => {
    const kind = /^</.test(part) ? "tk-p" : /^--?[A-Za-z]/.test(part) ? "tk-o" : /^[[\]|]$/.test(part) ? "tk-u" : index === 0 ? "" : "tk-s"
    if (index === 0) return escapeHtml(part).replace(/^(\S+)(.*)$/, '<span class="tk-f">$1</span><span class="tk-s">$2</span>')
    return part.trim() ? `<span class="${kind}">${escapeHtml(part)}</span>` : part
  })
  return `<span class="line">${html.join("")}</span>`
}

/** Highlighted `<code>` contents, one `<span class="line">` per line. */
export async function highlight(code: string, lang: string | null): Promise<string> {
  if (lang === "bash" && USAGE.test(code)) return highlightUsage(code)
  if (!lang) {
    return code
      .split("\n")
      .map((line) => `<span class="line">${escapeHtml(line)}</span>`)
      .join("\n")
  }
  highlighter ??= createHighlighter({ themes: [theme], langs: [...LANGS] })

  // The shell grammar reads the `<` of `<path>` as a redirect. A plain word
  // stands in for each placeholder while the grammar runs.
  const placeholders: string[] = []
  const source =
    lang === "bash"
      ? code.replace(/<[A-Za-z][\w:|.-]*>/g, (match) => {
          placeholders.push(match)
          return `Zq${placeholders.length - 1}qZ`
        })
      : code

  const html = (await highlighter).codeToHtml(source, { lang, theme: "docs" })
  const inner = html
    .slice(html.indexOf("<code>") + "<code>".length, html.lastIndexOf("</code>"))
    .replace(/ style="color:var\(--code-token-([a-z-]+)\)"/g, (_, token: string) => ` class="${TOKEN_CLASSES[token] ?? "tk-x"}"`)
    .replace(/ style="color:var\(--code-foreground\)"/g, "")
  if (lang !== "bash") return inner
  return inner
    .replace(/<span class="tk-s">(\s*--?[A-Za-z][\w-]*)<\/span>/g, '<span class="tk-o">$1</span>')
    .replace(/Zq(\d+)qZ/g, (_, index: string) => `<span class="tk-p">${escapeHtml(placeholders[Number(index)])}</span>`)
}
