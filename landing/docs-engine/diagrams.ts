import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { Nodes } from "mdast"
import remarkParse from "remark-parse"
import { unified } from "unified"

// Mermaid needs a browser to measure text, and a build has none. So each ```mermaid block of the docs and of the
// landing page is drawn ahead of time, and diagrams.json keeps the drawings. After a change to a block, run `pnpm dev`
// and open http://localhost:5173/scripts/diagrams.html: that page draws what is missing and saves it here.

/** The same diagram for a wide column, and from top to bottom for a phone. */
export type Drawing = { wide: string; tall: string }

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const FILE = path.join(import.meta.dirname, "diagrams.json")
const HISTORY = path.join(import.meta.dirname, "../src/landing/history.json")

export const DIAGRAM_HELP = "run `pnpm dev` and open http://localhost:5173/scripts/diagrams.html to draw it"

function blocks(markdown: string) {
  const codes: string[] = []
  const walk = (node: Nodes) => {
    if (node.type === "code" && node.lang === "mermaid") codes.push(node.value)
    if ("children" in node) node.children.forEach(walk)
  }
  walk(unified().use(remarkParse).parse(markdown))
  return codes
}

function readAll(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name)
    return entry.isDirectory() ? readAll(file) : file.endsWith(".md") ? [readFileSync(file, "utf8")] : []
  })
}

/** The Mermaid code of the landing page, in all its versions or only in the newest one. */
export function landingDiagrams(newest = false) {
  const { versions } = JSON.parse(readFileSync(HISTORY, "utf8")) as { versions: { text: string }[] }
  return [...new Set(versions.slice(newest ? -1 : 0).flatMap((version) => blocks(version.text)))]
}

/** The Mermaid code of every diagram on the site. With `newest`, without the old versions of the landing page. */
export function allDiagrams(newest = false) {
  const skill = readFileSync(path.join(REPO_ROOT, "skills/agent-fs/SKILL.md"), "utf8")
  return [...new Set([...landingDiagrams(newest), ...[...readAll(path.join(REPO_ROOT, "docs")), skill].flatMap(blocks)])]
}

export function readDrawings() {
  return JSON.parse(readFileSync(FILE, "utf8")) as Record<string, Drawing>
}

/** Keeps the drawings that a page still uses. */
export function saveDrawings(drawings: Record<string, Drawing>) {
  const all = { ...readDrawings(), ...drawings }
  const kept = Object.fromEntries(allDiagrams().flatMap((code) => (all[code] ? [[code, all[code]]] : [])))
  writeFileSync(FILE, `${JSON.stringify(kept, null, 1)}\n`)
}

/** The HTML of a diagram. CSS in src/site/site.css shows one of the two drawings and gives them their colors. */
export function diagramHtml({ wide, tall }: Drawing) {
  return `<div class="diagram"><div class="diagram-wide">${wide}</div><div class="diagram-tall">${tall}</div></div>`
}
