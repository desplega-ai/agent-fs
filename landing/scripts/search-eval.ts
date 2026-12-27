// Checks that the docs search finds the right place for real questions.
//   pnpm search:eval            fails when a question loses its answer
//   pnpm search:eval "a query"  prints the results of one query
import { buildLibrary } from "../docs-engine/library"
import { createIndex, excerpt, searchDocs } from "../src/docs/search-core"
import { CASES } from "./search-cases"

const { records } = await buildLibrary()
const index = createIndex(records)

const query = process.argv.slice(2).join(" ")
if (query) {
  for (const hit of searchDocs(index, query, 10)) {
    console.log(`${hit.score.toFixed(1).padStart(7)}  ${hit.id.padEnd(48)} ${excerpt(hit, hit.terms, 90)}`)
  }
  process.exit(0)
}

let first = 0
let topThree = 0
const lost: string[] = []
const started = performance.now()
for (const { q, want } of CASES) {
  const hits = searchDocs(index, q, 10).map((hit) => hit.id)
  const rank = hits.findIndex((id) => want.includes(id))
  if (rank === 0) first++
  if (rank >= 0 && rank < 3) topThree++
  if (rank < 0 || rank >= 3) lost.push(`"${q}" wants ${want.join(" or ")}, got ${hits.slice(0, 3).join(", ") || "nothing"}`)
}
const each = (performance.now() - started) / CASES.length
console.log(`${CASES.length} questions: first ${first}, top three ${topThree}, ${each.toFixed(1)} ms each, ${records.length} records`)
if (lost.length) {
  console.log(`Not in the top three:\n  ${lost.join("\n  ")}`)
  process.exit(1)
}
