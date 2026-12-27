import { createIndex, type DocsIndex, type SearchRecord } from "./search-core"

let index: Promise<DocsIndex> | undefined

/** Loads the search records once per visit, when the reader first goes near the search. */
export function loadIndex() {
  index ??= fetch("/docs-search.json")
    .then((response) => {
      if (!response.ok) throw new Error(`Search records: HTTP ${response.status}`)
      return response.json() as Promise<SearchRecord[]>
    })
    .then(createIndex)
  index.catch(() => {
    index = undefined
  })
  return index
}
