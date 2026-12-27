import path from "node:path"
import type { Element, ElementContent } from "hast"
import type { Blockquote, Code, Heading as MdHeading, Image, InlineCode, Link, LinkReference, Root, RootContent, Table, Text } from "mdast"
import { toString } from "mdast-util-to-string"
import rehypeStringify from "rehype-stringify"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import remarkRehype, { type Options as RehypeOptions } from "remark-rehype"
import { unified } from "unified"

import { highlight, labelOf, languageOf } from "./highlight"

// Neighbor fences with a `tab="…"` label, grouped after parsing.
type Tabs = { type: "tabs"; children: Code[] }
// A command and the text it printed, as one block.
type Run = { type: "run"; children: [Code, Code] }
declare module "mdast" {
  interface RootContentMap {
    tabs: Tabs
    run: Run
  }
  interface BlockContentMap {
    run: Run
  }
}

export type DocHeading = {
  depth: number
  id: string
  /** The id GitHub gives this heading, when it is a different one. */
  alias?: string
  text: string
}

export type DocSection = {
  /** Heading id, or "" for the text above the first heading. */
  id: string
  title: string
  /** Titles of the headings above this one, outermost first. */
  trail: string[]
  text: string
  code: string
}

export type CompiledDoc = {
  html: string
  headings: DocHeading[]
  sections: DocSection[]
  words: number
  /** Same-site links, for the dead link check. */
  links: { slug: string; hash: string; from: string }[]
  /** Files in the repository that a relative address means, for the same check. */
  files: { file: string; from: string }[]
}

export type CompileContext = {
  /** Path in the repository, for example `docs/mounting/README.md`. */
  sourcePath: string
  /** Repository path of each published page, for link rewriting. */
  slugBySource: Map<string, string>
  /** The HTML of a Mermaid diagram, by its code. Without one, the page shows the code. */
  diagram?: (code: string) => string | undefined
  /** Operation names: inline code that is exactly one of them becomes a link. */
  operations: ReadonlySet<string>
}

const SITE = "https://agent-fs.dev"
const REPO = "https://github.com/desplega-ai/agent-fs"
const METHOD = /^(GET|POST|PUT|PATCH|DELETE|ALL)\s+(\/\S*)$/

// The ids are public: links to these anchors exist outside the site.
export function slugify(value: string) {
  return value
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
}

/** The same files are read on GitHub, so links in them can use GitHub's ids. */
function githubSlug(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-")
}

/** The heading text as the old renderer read it, so the ids do not change. */
function headingSource(node: MdHeading) {
  return toString(node)
    .replace(/[`*_#>[\]]/g, "")
    .trim()
}

/** The path in the repository that a relative address means, or null for any other address. */
function repoFile(href: string, context: CompileContext) {
  if (/^([a-z][a-z0-9+.-]*:|[#/])/i.test(href)) return null
  return path.posix.join(path.posix.dirname(context.sourcePath), decodeURI(href.split("#")[0]))
}

function resolveHref(href: string, context: CompileContext) {
  if (href.startsWith("#") || href.startsWith("mailto:")) return href
  if (href.startsWith(`${SITE}/`)) return href.slice(SITE.length)
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href

  const [target, hash = ""] = href.split("#")
  const suffix = hash ? `#${hash}` : ""
  if (target.startsWith("/")) return target + suffix

  const file = path.posix.join(path.posix.dirname(context.sourcePath), target)
  if (file === "docs/openapi.json") return "/docs/openapi.json"
  const slug = context.slugBySource.get(file)
  if (slug) return `/docs/${slug}${suffix}`
  return `${REPO}/blob/main/${file}${suffix}`
}

function fenceMeta(meta: string | null | undefined) {
  const read = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(meta ?? "")?.[1]
  return { title: read("title"), tab: read("tab") }
}

function el(tagName: string, className: string | null, children: ElementContent[], properties: Element["properties"] = {}): Element {
  return { type: "element", tagName, properties: className ? { className: className.split(" "), ...properties } : properties, children }
}

const text = (value: string): ElementContent => ({ type: "text", value })
const raw = (value: string) => ({ type: "raw", value }) as unknown as ElementContent

const COPY_BUTTON = () =>
  el("button", "code-copy", [text("Copy")], { type: "button", dataCopy: "", ariaLabel: "Copy code", ariaLive: "polite" })

function pre(html: string, lang: string | null, properties: Element["properties"] = {}) {
  return el("pre", null, [el("code", null, [raw(html)])], { dataLang: lang ?? "text", tabIndex: 0, ...properties })
}

type Highlighted = Map<Code, string>

async function highlightAll(root: Root) {
  const nodes: Code[] = []
  const walk = (node: Root | RootContent) => {
    if (node.type === "code") nodes.push(node)
    if ("children" in node) for (const child of node.children) walk(child as RootContent)
  }
  walk(root)
  const done: Highlighted = new Map()
  await Promise.all(nodes.map(async (node) => done.set(node, await highlight(node.value, languageOf(node.lang)))))
  return done
}

/** Put neighbor fences that have a `tab="…"` label into one group, at every depth. */
function groupTabs(parent: { children: unknown[] }) {
  const out: RootContent[] = []
  for (const node of parent.children as RootContent[]) {
    const last = out[out.length - 1]
    if (node.type === "code" && fenceMeta(node.meta).tab) {
      if (last?.type === "tabs") last.children.push(node)
      else out.push({ type: "tabs", children: [node] })
      continue
    }
    if ("children" in node) groupTabs(node)
    out.push(node)
  }
  parent.children = out
}

function isOutput(node: { type: string } | undefined): node is Code {
  if (node?.type !== "code") return false
  const { lang, meta } = node as Code
  return (lang === "text" || lang === "diff") && !fenceMeta(meta).title && !fenceMeta(meta).tab
}

/** Join a `bash` block with the `text` block after it, at every depth. */
function groupRuns(parent: { children: unknown[] }) {
  const nodes = parent.children as RootContent[]
  const out: RootContent[] = []
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const next = nodes[i + 1]
    if (node.type === "code" && languageOf(node.lang) === "bash" && !fenceMeta(node.meta).tab && isOutput(next)) {
      out.push({ type: "run", children: [node, next] })
      i++
      continue
    }
    if ("children" in node) groupRuns(node)
    out.push(node)
  }
  parent.children = out
}

const CALLOUTS: Record<string, string> = {
  NOTE: "Note",
  TIP: "Tip",
  IMPORTANT: "Important",
  WARNING: "Warning",
  CAUTION: "Caution",
}

function plain(node: RootContent): { text: string; code: string } {
  if (node.type === "code") return { text: "", code: node.lang === "mermaid" ? "" : node.value }
  if (node.type === "table") {
    return { text: (node as Table).children.map((row) => row.children.map((cell) => toString(cell)).join(" · ")).join("\n"), code: "" }
  }
  if ("children" in node && node.type !== "paragraph" && node.type !== "heading") {
    const parts = node.children.map((child) => plain(child as RootContent))
    return { text: parts.map((part) => part.text).filter(Boolean).join("\n"), code: parts.map((part) => part.code).filter(Boolean).join("\n") }
  }
  // The page shows the marker of a callout as its title.
  return { text: toString(node).replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/, ""), code: "" }
}

export async function compileMarkdown(markdown: string, context: CompileContext): Promise<CompiledDoc> {
  const root = unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root

  // The page header shows the title, so the first H1 leaves the body.
  const first = root.children.findIndex((node) => node.type === "heading" && node.depth === 1)
  if (first >= 0) root.children.splice(first, 1)

  const headings: DocHeading[] = []
  const sections: DocSection[] = [{ id: "", title: "", trail: [], text: "", code: "" }]
  const ids = new Set<string>()
  const headingOf = new Map<MdHeading, DocHeading>()
  const links: CompiledDoc["links"] = []
  const files: CompiledDoc["files"] = []

  for (const node of root.children) {
    if (node.type === "heading") {
      const base = slugify(headingSource(node)) || "section"
      let id = base
      for (let count = 1; ids.has(id); count++) id = `${base}-${count}`
      ids.add(id)
      const title = toString(node)
      const parents: DocHeading[] = []
      for (const heading of headings) {
        while (parents.length && parents[parents.length - 1].depth >= heading.depth) parents.pop()
        parents.push(heading)
      }
      while (parents.length && parents[parents.length - 1].depth >= node.depth) parents.pop()
      const heading: DocHeading = { depth: node.depth, id, text: title }
      headings.push(heading)
      headingOf.set(node, heading)
      sections.push({ id, title, trail: parents.map((parent) => parent.text), text: "", code: "" })
      continue
    }
    const section = sections[sections.length - 1]
    const { text: words, code } = plain(node)
    if (words) section.text += (section.text ? "\n" : "") + words
    if (code) section.code += (section.code ? "\n" : "") + code
  }

  // The address that GitHub gives a heading also works, unless another heading of the page has it.
  const taken = new Set(headings.map((heading) => heading.id))
  const repeats = new Map<string, number>()
  for (const heading of headings) {
    const base = githubSlug(heading.text)
    const seen = repeats.get(base) ?? 0
    repeats.set(base, seen + 1)
    const alias = seen ? `${base}-${seen}` : base
    if (!alias || taken.has(alias)) continue
    taken.add(alias)
    heading.alias = alias
  }

  const highlighted = await highlightAll(root)
  groupTabs(root)
  groupRuns(root)

  let tabGroups = 0
  let depthInLink = 0
  let depthInHeading = 0
  let sectionTitle = "Introduction"
  const tableLabels = new Set<string>()

  const handlers: NonNullable<RehypeOptions["handlers"]> = {
    // The product name must not break after its hyphen at the end of a line.
    text(_state, node: Text) {
      return node.value
        .split(/(agent-fs)/)
        .filter(Boolean)
        .map((part) => (part === "agent-fs" ? el("span", "name", [text(part)]) : text(part)))
    },
    heading(state, node: MdHeading) {
      const own = headingOf.get(node)
      // A heading inside a quote or a list starts no section, so it has no address.
      if (!own) return el(`h${node.depth}`, null, state.all(node) as ElementContent[])
      const { id, alias } = own
      sectionTitle = toString(node)
      const method = METHOD.exec(toString(node).trim())
      depthInHeading++
      const children = method
        ? [el("span", "method", [text(method[1])], { dataMethod: method[1] }), text(" "), el("code", null, [text(method[2])])]
        : (state.all(node) as ElementContent[])
      depthInHeading--
      const anchor = el("a", "anchor", children, { href: `#${id}` })
      return el(`h${node.depth}`, null, alias ? [el("span", "alias", [], { id: alias }), anchor] : [anchor], { id })
    },
    code(_state, node: Code) {
      const drawing = node.lang === "mermaid" ? context.diagram?.(node.value) : undefined
      if (drawing) return el("figure", "code plain", [raw(drawing)])
      const lang = languageOf(node.lang)
      const { title } = fenceMeta(node.meta)
      // Plain text is a diagram or an output: it needs no label.
      if (!title && !lang) return el("figure", "code plain", [pre(highlighted.get(node)!, lang)])
      return el("figure", "code", [
        el("figcaption", null, [el("span", null, [text(title ?? labelOf(lang))]), COPY_BUTTON()]),
        pre(highlighted.get(node)!, lang),
      ])
    },
    run(_state, node: Run) {
      const [command, output] = node.children
      return el("figure", "code", [
        el("figcaption", null, [el("span", null, [text(fenceMeta(command.meta).title ?? labelOf("bash"))]), COPY_BUTTON()]),
        pre(highlighted.get(command)!, "bash"),
        pre(highlighted.get(output)!, languageOf(output.lang), { className: ["output"], ariaLabel: "Output" }),
      ])
    },
    tabs(_state, node: Tabs) {
      const group = `tabs-${++tabGroups}`
      const names = node.children.map((child) => fenceMeta(child.meta).tab!)
      return el("figure", "code tabs", [
        el("figcaption", null, [
          el(
            "div",
            "tablist",
            names.map((name, index) =>
              el("button", null, [text(name)], {
                type: "button",
                role: "tab",
                id: `${group}-t${index}`,
                ariaControls: [`${group}-p${index}`],
                ariaSelected: index === 0 ? "true" : "false",
                tabIndex: index === 0 ? 0 : -1,
                dataTab: name,
              }),
            ),
            { role: "tablist", ariaLabel: "Show this example for" },
          ),
          COPY_BUTTON(),
        ]),
        ...node.children.map((child, index) =>
          pre(highlighted.get(child)!, languageOf(child.lang), {
            role: "tabpanel",
            id: `${group}-p${index}`,
            ariaLabelledBy: [`${group}-t${index}`],
            hidden: index !== 0,
            dataTab: names[index],
          }),
        ),
      ])
    },
    table(state, node: Table) {
      const [head, ...rows] = node.children
      const cells = (row: Table["children"][number], tag: string) =>
        el(
          "tr",
          null,
          row.children.map((cell, index) => {
            const align = node.align?.[index]
            return el(toString(cell) ? tag : "td", null, state.all(cell) as ElementContent[], align ? { dataAlign: align } : {})
          }),
        )
      // Screen readers list these regions, so each name must be unique.
      const base = `Table in ${sectionTitle}: ${head.children.map((cell) => toString(cell)).filter(Boolean).join(", ")}`
      let label = base
      for (let count = 2; tableLabels.has(label); count++) label = `${base} (${count})`
      tableLabels.add(label)
      return el(
        "div",
        "table",
        [el("table", null, [el("thead", null, [cells(head, "th")]), el("tbody", null, rows.map((row) => cells(row, "td")))])],
        { role: "region", tabIndex: 0, ariaLabel: label },
      )
    },
    blockquote(state, node: Blockquote) {
      const lead = node.children[0]
      const marker = lead?.type === "paragraph" && lead.children[0]?.type === "text" ? /^\[!([A-Z]+)\]\s*/.exec(lead.children[0].value) : null
      if (marker && CALLOUTS[marker[1]]) {
        const start = (lead as Extract<RootContent, { type: "paragraph" }>).children[0] as { value: string }
        start.value = start.value.slice(marker[0].length)
        return el("div", "callout", [el("p", "callout-title", [text(CALLOUTS[marker[1]])]), ...(state.wrap(state.all(node), true) as ElementContent[])], {
          dataKind: marker[1].toLowerCase(),
        })
      }
      return el("blockquote", null, state.wrap(state.all(node), true) as ElementContent[])
    },
    link(state, node: Link) {
      const file = repoFile(node.url, context)
      if (file) files.push({ file, from: node.url })
      const href = resolveHref(node.url, context)
      const page = /^\/docs(?:\/([a-z0-9-]+))?(?:#(.*))?$/.exec(href)
      if (page) links.push({ slug: page[1] ?? "", hash: page[2] ?? "", from: node.url })
      if (href.startsWith("#")) links.push({ slug: context.slugBySource.get(context.sourcePath) ?? "", hash: href.slice(1), from: node.url })
      depthInLink++
      const children = state.all(node) as ElementContent[]
      depthInLink--
      const external = /^https?:/.test(href)
      return el("a", null, children, external ? { href, target: "_blank", rel: ["noopener"] } : { href })
    },
    // `[text][name]` with `[name]: ./file.md` elsewhere is the same link.
    linkReference(state, node: LinkReference) {
      const { url } = state.definitionById.get(node.identifier.toUpperCase())!
      return handlers.link!(state, { type: "link", url, children: node.children }, undefined)
    },
    image(_state, node: Image) {
      const file = repoFile(node.url, context)
      if (file) files.push({ file, from: node.url })
      // public/docs/ is a copy of docs/.
      return el("img", null, [], { src: file?.startsWith("docs/") ? `/${file}` : node.url, alt: node.alt ?? "", title: node.title ?? undefined })
    },
    inlineCode(_state, node: InlineCode) {
      const code = el("code", null, [text(node.value)])
      if (depthInLink || depthInHeading || !context.operations.has(node.value)) return code
      return el("a", "op", [code], { href: `/docs/operations#${node.value}` })
    },
  }

  const processor = unified().use(remarkRehype, { allowDangerousHtml: true, handlers }).use(rehypeStringify, { allowDangerousHtml: true })
  const html = processor.stringify(await processor.run(root))

  const used = sections.filter((section) => section.id || section.text || section.code)
  const words = used.reduce((sum, section) => sum + section.text.split(/\s+/).filter(Boolean).length, 0)
  return { html, headings, sections: used, words, links, files }
}
