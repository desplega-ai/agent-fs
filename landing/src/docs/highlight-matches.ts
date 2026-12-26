// Marks the words a reader searched for, in the preview and on the page they
// open. It uses the CSS Custom Highlight API, so the HTML does not change.
// Browsers without it show the page with no marks.

const KEY = "agent-fs:docs-terms"

function escape(term: string) {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function paintMatches(root: HTMLElement, terms: string[], name: string) {
  if (!("highlights" in CSS) || terms.length === 0) return () => {}
  const pattern = new RegExp(`(?<![A-Za-z0-9])(?:${[...terms].sort((a, b) => b.length - a.length).map(escape).join("|")})[a-z]{0,3}`, "gi")
  const ranges: Range[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode() && ranges.length < 400) {
    const node = walker.currentNode as Text
    if (node.parentElement?.closest("button")) continue
    for (const match of node.data.matchAll(pattern)) {
      const range = new Range()
      range.setStart(node, match.index)
      range.setEnd(node, match.index + match[0].length)
      ranges.push(range)
    }
  }
  CSS.highlights.set(name, new Highlight(...ranges))
  return () => void CSS.highlights.delete(name)
}

/** Tells the next page which words brought the reader there. */
export function rememberTerms(slug: string, terms: string[]) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ slug, terms, at: Date.now() }))
  } catch {
    // Without storage the page opens with no marks.
  }
}

export function takeTerms(slug: string): string[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as { slug: string; terms: string[]; at: number } | null
    if (!saved || saved.slug !== slug || Date.now() - saved.at > 15_000) return []
    sessionStorage.removeItem(KEY)
    return saved.terms
  } catch {
    return []
  }
}

/** One section of a page: its heading and everything up to the next heading of the same level. */
export function sectionOf(html: string, anchor: string) {
  const body = new DOMParser().parseFromString(html, "text/html").body
  const start = anchor ? body.querySelector(`#${CSS.escape(anchor)}`) : body.firstElementChild
  if (!start) return ""
  const depth = anchor ? Number(start.tagName.slice(1)) : 2
  let out = start.outerHTML
  for (let node = start.nextElementSibling; node; node = node.nextElementSibling) {
    if (/^H[1-6]$/.test(node.tagName) && Number(node.tagName.slice(1)) <= depth) break
    out += node.outerHTML
    if (out.length > 24_000) break
  }
  return out
}
