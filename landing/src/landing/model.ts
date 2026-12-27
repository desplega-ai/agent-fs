// The history of /landing.md, worked out once when the module loads: the lines of each version, what each version
// changed, and the comments that asked for it.

import raw from "./history.json"

export type Kind = "h1" | "h2" | "li" | "p" | "img" | "blank" | "fence" | "code"

/** One picture of a line like `![alt](/art/one.webp "caption")`. */
export type Picture = { alt: string; src: string; caption?: string }

export type Line = {
  /** The same id in two versions means the line did not change between them. */
  id: number
  text: string
  kind: Kind
  /** On a line that has only pictures. */
  pictures?: Picture[]
}

export type Version = { version: number; author: string; message: string; createdAt: string; lines: Line[] }

export type Comment = {
  id: string
  /** The line that the comment is about, in the version before its answer. */
  line: number | null
  author: string
  body: string
  createdAt: string
  replies: { author: string; body: string; createdAt: string }[]
}

/** A picture file of the drive. `dark` is the same picture for the dark mode, when there is one. */
export type PictureFile = { width: number; height: number; dark?: string }

type RawHistory = {
  /** The names of the authors, by id. */
  authors: Record<string, string>
  pictures: Record<string, PictureFile>
  versions: { version: number; author: string; message: string; createdAt: string; text: string }[]
  /** `answeredIn` is the version that answered the comment. */
  comments: (Comment & { answeredIn: number | null })[]
}

// scripts/pull-history.ts writes this file.
const history: RawHistory = raw

export const PICTURES = history.pictures

const PORTRAITS: Partial<Record<string, string>> = {
  writer: "/art/swarm-writer.webp",
  reviewer: "/art/swarm-reviewer.webp",
  checker: "/art/swarm-researcher.webp",
  editor: "/art/swarm-lead.webp",
  designer: "/art/swarm-designer.webp",
  owner: "/art/hand.webp",
}

export function authorOf(id: string) {
  return { id, name: history.authors[id] ?? id, portrait: PORTRAITS[id] }
}

/** Longest common subsequence of two lists, as index pairs. Earliest matches win. */
function match(a: string[], b: string[]): [number, number][] {
  const width = b.length + 1
  const table = new Uint16Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }
  const pairs: [number, number][] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) pairs.push([i++, j++])
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++
    else j++
  }
  return pairs
}

/** Character ranges in one line, as [start, end). */
export type Ranges = [number, number][]

/** Words that left a line, and the place in the new line where they stood. */
export type Cut = { at: number; text: string }

/** Which words came and which words left, when one line replaced another. */
function wordDiff(before: string, after: string) {
  const words = (text: string) => [...text.matchAll(/\S+/g)].map((found) => ({ word: found[0], start: found.index, end: found.index + found[0].length }))
  const a = words(before)
  const b = words(after)
  const mates = new Map(
    match(
      a.map((item) => item.word),
      b.map((item) => item.word),
    ),
  )
  const kept = new Set(mates.values())
  const came: Ranges = []
  b.forEach((item, index) => {
    if (kept.has(index)) return
    const last = came[came.length - 1]
    if (last && !kept.has(index - 1)) last[1] = item.end
    else came.push([item.start, item.end])
  })
  // Each run of removed words goes back in after the last word that both lines share.
  const cuts: Cut[] = []
  let place = 0
  let run: string[] = []
  const flush = () => {
    if (run.length) cuts.push({ at: place, text: run.join(" ") })
    run = []
  }
  a.forEach((item, index) => {
    const mate = mates.get(index)
    if (mate === undefined) return void run.push(item.word)
    flush()
    place = b[mate].end
  })
  flush()
  return { came, cuts, alike: mates.size / Math.max(1, a.length, b.length) }
}

/** How one line of a version differs from the version before. */
export type Change = { came: Ranges; cuts: Cut[] } | "new"

export type Changes = {
  /** By line id. A line that is not here did not change. */
  lines: ReadonlyMap<number, Change>
  /** Lines that left, by the id of the line that stands after them, or -1 for the end of the file. */
  gone: ReadonlyMap<number, Line[]>
  /** True when most of the text is new. Then the marks would cover the page and say nothing. */
  rewrite: boolean
}

const NOTHING: Changes = { lines: new Map(), gone: new Map(), rewrite: false }

/** What a version changed. The first version has nothing to compare with. */
export function changesOf(versions: Version[], index: number): Changes {
  if (index <= 0) return NOTHING
  const from = versions[index - 1].lines
  const to = versions[index].lines
  const lines = new Map<number, Change>()
  const gone = new Map<number, Line[]>()
  const inFrom = new Set(from.map((line) => line.id))
  const inTo = new Set(to.map((line) => line.id))
  let i = 0
  let j = 0
  while (i < from.length || j < to.length) {
    const out: Line[] = []
    const came: Line[] = []
    while (i < from.length && !inTo.has(from[i].id)) out.push(from[i++])
    while (j < to.length && !inFrom.has(to[j].id)) came.push(to[j++])
    const inline = new Set<number>()
    for (const line of came) {
      if (line.kind === "blank") continue
      lines.set(line.id, "new")
      // A line of words that keeps most of an old one shows only the words that changed.
      if (line.kind === "code" || line.kind === "fence" || line.kind === "img") continue
      const best = out
        .filter((old) => old.kind === line.kind && !inline.has(old.id))
        .map((old) => ({ old, diff: wordDiff(old.text, line.text) }))
        .sort((x, y) => y.diff.alike - x.diff.alike)[0]
      if (!best || best.diff.alike < 0.45) continue
      lines.set(line.id, { came: best.diff.came, cuts: best.diff.cuts })
      inline.add(best.old.id)
    }
    const left = out.filter((line) => line.kind !== "blank" && !inline.has(line.id))
    if (left.length) gone.set(came[0]?.id ?? to[j]?.id ?? -1, left)
    i++
    j++
  }
  const words = to.filter((line) => line.kind !== "blank")
  const rewrite = words.filter((line) => lines.get(line.id) === "new").length > words.length * 0.6
  return { lines, gone, rewrite }
}

/** "new" and "gone" for a whole block, "words" when only a part of it changed. */
export type State = "new" | "gone" | "words"

export type CodeLine = { line: Line; state?: "new" | "gone" }

export type Block =
  | { key: string; kind: "h1" | "h2" | "li" | "p" | "img"; state?: State; line: Line; change?: Change }
  | { key: string; kind: "code"; state?: State; lang: string; lines: CodeLine[] }

/** The blocks of a page in reading order. A block that left stands before the one that took its place. */
export function blocksOf(lines: Line[], changes: Changes | null): Block[] {
  const blocks: Block[] = []
  const gone = (before: number): CodeLine[] => (changes?.gone.get(before) ?? []).map((line) => ({ line, state: "gone" }))
  const rows: CodeLine[] = [...lines.flatMap((line) => [...gone(line.id), { line, state: changes?.lines.get(line.id) === "new" ? ("new" as const) : undefined }]), ...gone(-1)]
  /** The code block that is open, and the block of removed code before it. */
  let open: Extract<Block, { kind: "code" }> | null = null
  let removed: Extract<Block, { kind: "code" }> | null = null
  for (const { line, state } of rows) {
    if (line.kind === "blank") continue
    if (line.kind !== "fence" && line.kind !== "code") {
      const change = state === "gone" ? undefined : changes?.lines.get(line.id)
      blocks.push({ key: `${state === "gone" ? "-" : ""}${line.id}`, kind: line.kind, state: state ?? (change && "words"), line, change })
      removed = null
    } else if (state === "gone") {
      const block: Extract<Block, { kind: "code" }> = open ?? removed ?? { key: `-${line.id}`, kind: "code", state: "gone", lang: "", lines: [] }
      if (line.kind === "code") block.lines.push({ line, state })
      if (open) open.state = "words"
      else if (!removed) {
        removed = block
        blocks.push(block)
      }
    } else if (line.kind === "code") {
      open?.lines.push({ line, state })
      if (open && state === "new") open.state ??= "words"
    } else {
      removed = null
      if (!open) blocks.push((open = { key: String(line.id), kind: "code", state, lang: line.text.slice(3).trim(), lines: [] }))
      else open = null
    }
  }
  return blocks.filter((block) => block.kind !== "code" || block.lines.length > 0)
}

/** The text of a block of code as it is in this version. */
export function codeOf(lines: CodeLine[]) {
  return lines
    .filter((item) => item.state !== "gone")
    .map((item) => item.line.text)
    .join("\n")
}

const PICTURE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g

/** The pictures of a line that has nothing else, or undefined. */
function picturesOf(text: string): Picture[] | undefined {
  if (!text.startsWith("![") || text.replace(PICTURE, "").trim() !== "") return undefined
  return [...text.matchAll(PICTURE)].map(([, alt, src, caption]) => ({ alt, src, caption }))
}

let nextId = 1

function read(text: string, before: Line[]): Line[] {
  const texts = text.replace(/\n+$/, "").split("\n")
  const kept = new Map(
    match(
      before.map((line) => line.text),
      texts,
    ).map(([i, j]) => [j, before[i].id]),
  )
  let inCode = false
  return texts.map((line, index) => {
    const pictures = inCode ? undefined : picturesOf(line)
    let kind: Kind = "p"
    if (line.startsWith("```")) {
      kind = "fence"
      inCode = !inCode
    } else if (inCode) kind = "code"
    else if (line.trim() === "") kind = "blank"
    else if (line.startsWith("# ")) kind = "h1"
    else if (line.startsWith("## ")) kind = "h2"
    else if (line.startsWith("- ")) kind = "li"
    else if (pictures) kind = "img"
    return { id: kept.get(index) ?? nextId++, text: line, kind, ...(pictures && { pictures }) }
  })
}

/** Every version, oldest first. */
export const VERSIONS: Version[] = [...history.versions]
  .sort((a, b) => a.version - b.version)
  .reduce<Version[]>((all, { text, ...version }) => [...all, { ...version, lines: read(text, all[all.length - 1]?.lines ?? []) }], [])

/** The comments that a version answered, in the order of their lines. */
export function reasonsFor(index: number): Comment[] {
  return history.comments.filter((comment) => comment.answeredIn === VERSIONS[index].version)
}

export type Token = { type: "text" | "code" | "bold"; text: string; start: number; end: number } | { type: "link"; text: string; href: string; start: number; end: number }

const INLINE = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g

/** Splits a line of Markdown, from the character `at`, into text, code, bold and links. */
export function tokenize(line: string, at = 0): Token[] {
  const tokens: Token[] = []
  let last = at
  for (const found of line.matchAll(INLINE)) {
    const start = found.index
    if (start < at) continue
    const end = start + found[0].length
    if (start > last) tokens.push({ type: "text", text: line.slice(last, start), start: last, end: start })
    if (found[1] !== undefined) tokens.push({ type: "code", text: found[1], start, end })
    else if (found[2] !== undefined) tokens.push({ type: "bold", text: found[2], start, end })
    else tokens.push({ type: "link", text: found[3], href: found[4], start, end })
    last = end
  }
  if (last < line.length) tokens.push({ type: "text", text: line.slice(last), start: last, end: line.length })
  return tokens
}

/** The id that a heading has in the address of the page. `#history` opens the history, so no heading gets that one. */
export function slug(heading: string) {
  const id = heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
  return id === "history" ? undefined : id
}
