import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { DOC_METADATA } from "../src/content/doc-metadata"
import type { SearchRecord } from "../src/docs/search-core"
import { compileMarkdown, type CompiledDoc, type DocHeading } from "./compile"
import { diagramHtml, readDrawings } from "./diagrams"
import { missingOperationInfo, operationsMarkdown, readOperations, type OpenApiSpec } from "./operations"

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
export const SPEC_PATH = "docs/openapi.json"

export type LibraryDoc = CompiledDoc & { slug: string; toc: string }

export type Library = {
  docs: Map<string, LibraryDoc>
  records: SearchRecord[]
  /** Files, pages and headings that something points to and that do not exist. */
  problems: string[]
}

export async function readSpec(): Promise<OpenApiSpec> {
  return JSON.parse(await readFile(path.join(REPO_ROOT, SPEC_PATH), "utf8"))
}

/** The markdown of a page, as the site publishes it. */
export async function readMarkdown(sourcePath: string, spec: OpenApiSpec) {
  if (sourcePath === SPEC_PATH) return operationsMarkdown(spec)
  const markdown = await readFile(path.join(REPO_ROOT, sourcePath), "utf8")
  // The frontmatter of the skill file is for agents that load it, not for readers.
  return markdown.replace(/^---[\s\S]*?\n---\n+/, "")
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function tocHtml(headings: DocHeading[]) {
  return headings
    .filter((heading) => heading.depth <= 3)
    .map((heading) => `<li data-depth="${heading.depth}"><a href="#${heading.id}">${escapeHtml(heading.text).replace(/agent-fs/g, '<span class="name">agent-fs</span>')}</a></li>`)
    .join("")
}

export async function buildLibrary(): Promise<Library> {
  const spec = await readSpec()
  const operations = readOperations(spec)
  const operationNames = new Set(operations.map((op) => op.name))
  const keywordsByOperation = new Map(operations.map((op) => [op.name, op.keywords]))
  const slugBySource = new Map(DOC_METADATA.map((doc) => [doc.sourcePath, doc.slug]))

  const pages = DOC_METADATA.filter((doc) => existsSync(path.join(REPO_ROOT, doc.sourcePath)))
  const problems = DOC_METADATA.filter((doc) => !pages.includes(doc)).map((doc) => `${doc.sourcePath}: the file does not exist`)
  problems.push(...missingOperationInfo(spec).map((name) => `${SPEC_PATH}: the operation "${name}" needs an entry in landing/docs-engine/operations.ts`))

  const drawings = readDrawings()
  const diagram = (code: string) => drawings[code] && diagramHtml(drawings[code])
  const docs = new Map<string, LibraryDoc>()
  await Promise.all(
    pages.map(async (doc) => {
      const markdown = await readMarkdown(doc.sourcePath, spec)
      const compiled = await compileMarkdown(markdown, { sourcePath: doc.sourcePath, slugBySource, diagram, operations: operationNames })
      docs.set(doc.slug, { ...compiled, slug: doc.slug, toc: tocHtml(compiled.headings) })
    }),
  )

  const records: SearchRecord[] = []
  for (const doc of pages) {
    const { sections } = docs.get(doc.slug)!
    const intro = sections.find((section) => section.id === "")
    records.push({
      id: doc.slug,
      slug: doc.slug,
      anchor: "",
      page: doc.title,
      title: doc.title,
      trail: [],
      group: doc.section,
      kind: "page",
      keywords: doc.keywords ?? "",
      text: [doc.summary, intro?.text].filter(Boolean).join("\n"),
      code: intro?.code ?? "",
    })
    for (const section of sections) {
      if (!section.id) continue
      const isOperation = doc.slug === "operations" && operationNames.has(section.title)
      records.push({
        id: `${doc.slug}#${section.id}`,
        slug: doc.slug,
        anchor: section.id,
        page: doc.title,
        title: section.title,
        trail: section.trail,
        group: doc.section,
        kind: isOperation ? "operation" : "section",
        keywords: isOperation ? (keywordsByOperation.get(section.title) ?? "") : "",
        text: section.text,
        code: section.code,
      })
    }
  }

  for (const doc of pages) {
    const { links, files } = docs.get(doc.slug)!
    for (const { file, from } of files) if (!existsSync(path.join(REPO_ROOT, file))) problems.push(`${doc.sourcePath}: no file for ${from}`)
    for (const link of links) {
      if (link.slug === "") continue
      const target = docs.get(link.slug)
      if (!target) problems.push(`${doc.sourcePath}: no page for ${link.from}`)
      else if (link.hash && !target.headings.some((heading) => heading.id === link.hash || heading.alias === link.hash)) problems.push(`${doc.sourcePath}: no heading for ${link.from}`)
    }
  }
  return { docs, records, problems }
}
