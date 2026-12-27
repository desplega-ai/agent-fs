import MiniSearch, { type SearchResult } from "minisearch"

/** One searchable place in the docs: a page, a section of it, or an operation. */
export type SearchRecord = {
  id: string
  slug: string
  /** Heading id, or "" for the top of the page. */
  anchor: string
  /** Title of the page. */
  page: string
  /** Title of this section, or of the page. */
  title: string
  /** Section titles between the page and this one. */
  trail: string[]
  group: string
  kind: "page" | "section" | "operation"
  /** Other words people use for this. */
  keywords: string
  text: string
  code: string
}

export type SearchHit = SearchRecord & { score: number; terms: string[] }

const BETWEEN_WORDS = /[\s"'`()[\]{}<>|,;:!?=*#&^%$@~+·…]+/

function trimWord(word: string) {
  return word.replace(/^[-./\\_]+|[-./\\_]+$/g, "")
}

/** `share-create` has the parts `share` and `create`, `expectedVersion` has `expected` and `version`. */
function partsOf(word: string) {
  const parts = word.split(/[-./\\_]+|(?<=[a-z0-9])(?=[A-Z])/).filter((part) => part.length > 1)
  return parts.length > 1 ? parts : []
}

/** Every word of a text, whole and in its parts. */
export function tokenize(text: string): string[] {
  return text
    .split(BETWEEN_WORDS)
    .map(trimWord)
    .filter(Boolean)
    .flatMap((word) => [word, ...partsOf(word)])
}

// Question words and glue never help to find a page.
const STOP = new Set(
  "a an and are as at be being by can cant could do does doesnt dont for from get give has have how i in into is isnt it its me my of off on or our out should so that the their them there this to up use using want was we what when where which who why will with without wont you your".split(" "),
)

/** Enough stemming to match plurals and verb forms, and nothing cleverer. */
function stem(term: string) {
  if (term.length > 5 && term.endsWith("ies")) return `${term.slice(0, -3)}y`
  if (term.length > 5 && term.endsWith("ing")) return term.slice(0, -3)
  if (term.length > 4 && term.endsWith("es") && /(s|x|z|ch|sh)es$/.test(term)) return term.slice(0, -2)
  if (term.length > 3 && term.endsWith("s") && !/(ss|us|is)$/.test(term)) return term.slice(0, -1)
  if (term.length > 4 && term.endsWith("ed")) return term.slice(0, -2)
  return term
}

export function processTerm(term: string) {
  const lower = term.toLowerCase()
  return lower.length < 2 || STOP.has(lower) ? null : stem(lower)
}

// Words of other tools for the words these docs use. Only queries expand.
const SYNONYMS: Record<string, string[]> = {
  presigned: ["signed-url"],
  presign: ["signed-url"],
  undo: ["revert"],
  rollback: ["revert"],
  restore: ["revert"],
  history: ["log", "version"],
  rename: ["mv"],
  move: ["mv"],
  copy: ["cp"],
  delete: ["rm"],
  remove: ["rm"],
  read: ["cat"],
  kick: ["remove"],
  deliver: ["delivery"],
  show: ["appear"],
  missing: ["appear"],
  create: ["make"],
  user: ["member"],
  organization: ["org"],
  organisation: ["org"],
  login: ["auth", "key"],
  token: ["key"],
  password: ["share-create"],
  permission: ["role"],
  access: ["role"],
  semantic: ["embedding", "search"],
  vector: ["vec-search", "embedding"],
  claude: ["mcp"],
  cursor: ["mcp"],
  codex: ["mcp"],
  docker: ["container"],
  nfs: ["mount"],
  fuse: ["mount"],
  conflict: ["expected-version"],
  concurrency: ["expected-version"],
  lock: ["expected-version"],
  bucket: ["s3"],
  otel: ["opentelemetry"],
  tracing: ["opentelemetry", "trace"],
  duckdb: ["sql"],
  csv: ["sql"],
  install: ["getting-started"],
}
const SYNONYMS_BY_STEM = new Map(Object.entries(SYNONYMS).map(([word, others]) => [stem(word), others]))

const FIELD_BOOST = { title: 6, page: 2.5, keywords: 5, context: 1.5, text: 1, code: 0.8 }

export function createIndex(records: SearchRecord[]) {
  const byId = new Map(records.map((record) => [record.id, record]))
  const index = new MiniSearch<SearchRecord>({
    fields: Object.keys(FIELD_BOOST),
    storeFields: ["kind"],
    // `context`: a section also answers to the search words of its page.
    extractField: (record, field) => (field === "context" ? (record.anchor && byId.get(record.slug)?.keywords) || "" : record[field as keyof SearchRecord]),
    tokenize,
    processTerm,
  })
  index.addAll(records)
  return { index, byId }
}

export type DocsIndex = ReturnType<typeof createIndex>

const KIND_BOOST = { page: 1.25, operation: 1, section: 1 }

function scaled(factor: number) {
  return Object.fromEntries(Object.entries(FIELD_BOOST).map(([field, boost]) => [field, boost * factor]))
}

const EXACT_ONLY = { fuzzy: false, prefix: false } as const

/** One query per word: the word itself, or all of its parts, or another word for it. */
function wordQueries(query: string) {
  // The product name is on every page. It says nothing next to other words.
  const all = query.split(BETWEEN_WORDS).map(trimWord).filter(Boolean)
  const others = all.filter((word) => word.toLowerCase() !== "agent-fs")
  const words = others.some((word) => processTerm(word)) ? others : all
  const seen = new Set<string>()
  return words.flatMap((word) => {
    const whole = processTerm(word)
    if (!whole || seen.has(whole)) return []
    seen.add(whole)
    const parts = partsOf(word).map(processTerm).filter((part): part is string => Boolean(part))
    return [
      {
        combineWith: "OR" as const,
        queries: [
          parts.length ? { queries: [whole], boost: scaled(4), ...EXACT_ONLY } : whole,
          ...(parts.length ? [{ combineWith: "AND" as const, queries: parts, boost: scaled(0.15) }] : []),
          ...(SYNONYMS_BY_STEM.get(whole) ?? []).map((other) => ({ queries: [other], boost: scaled(0.35), ...EXACT_ONLY })),
        ],
      },
    ]
  })
}

export function searchDocs({ index, byId }: DocsIndex, query: string, limit = 24): SearchHit[] {
  const words = wordQueries(query)
  if (words.length === 0) return []

  const run = (combineWith: "AND" | "OR"): SearchResult[] =>
    index.search(
      { combineWith, queries: words },
      {
        // The words are ready to use: do not split or stem them again.
        tokenize: (term) => [term],
        processTerm: (term) => term,
        boost: FIELD_BOOST,
        prefix: (term) => term.length > 1,
        fuzzy: (term) => (term.length > 7 ? 2 : term.length > 3 ? 1 : false),
        weights: { fuzzy: 0.35, prefix: 0.6 },
        boostDocument: (_id, _term, stored) => KIND_BOOST[(stored?.kind as SearchRecord["kind"]) ?? "section"],
      },
    )

  let results = run("AND")
  // A long question rarely has every word in one section.
  if (results.length < 4 && words.length > 1) {
    const seen = new Set(results.map((result) => result.id))
    results = [...results, ...run("OR").filter((result) => !seen.has(result.id)).map((result) => ({ ...result, score: result.score * 0.6 }))]
  }

  const exact = query.trim().toLowerCase()
  return results
    .map((result) => {
      const record = byId.get(result.id as string)!
      const title = record.title.toLowerCase()
      const bonus = title === exact ? 3 : title.startsWith(exact) ? 1.5 : 1
      return { ...record, score: result.score * bonus, terms: result.terms }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

/** Finds the words that the index matched, also with an ending: `retry` finds "retries" too. */
export function patternOf(terms: string[]) {
  const words = [...terms].sort((a, b) => b.length - a.length).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/y$/, "(?:y|ies)"))
  return new RegExp(`(?<![A-Za-z0-9])(?:${words.join("|")})[a-z]{0,3}`, "gi")
}

export type Piece = { text: string; hit: boolean }

/** Split text into matched and unmatched pieces, by the words the index matched. */
export function highlightPieces(text: string, terms: string[]): Piece[] {
  if (terms.length === 0) return [{ text, hit: false }]
  const pieces: Piece[] = []
  let last = 0
  for (const match of text.matchAll(patternOf(terms))) {
    if (match.index > last) pieces.push({ text: text.slice(last, match.index), hit: false })
    pieces.push({ text: match[0], hit: true })
    last = match.index + match[0].length
  }
  if (last < text.length) pieces.push({ text: text.slice(last), hit: false })
  return pieces
}

/** The line of the section that holds most of the matched words. */
export function excerpt(record: SearchRecord, terms: string[], length = 160): string {
  const lines = `${record.text}\n${record.code}`.split("\n").filter((line) => line.trim())
  let best = lines[0] ?? ""
  let bestScore = -1
  for (const line of lines) {
    const lower = line.toLowerCase()
    const score = terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0)
    if (score > bestScore) {
      best = line
      bestScore = score
    }
  }
  if (best.length <= length) return best
  const lower = best.toLowerCase()
  const at = Math.min(...terms.map((term) => lower.indexOf(term)).filter((position) => position >= 0), best.length)
  const start = Math.max(0, Math.min(at - 40, best.length - length))
  const from = start === 0 ? 0 : best.indexOf(" ", start) + 1
  const lead = from > 0 ? "…" : ""
  if (from + length >= best.length) return lead + best.slice(from)
  const cut = best.slice(from, from + length)
  return `${lead}${cut.slice(0, cut.lastIndexOf(" ") > 80 ? cut.lastIndexOf(" ") : cut.length)}…`
}
