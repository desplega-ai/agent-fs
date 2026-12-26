import { use } from "react"

export type DocData = { html: string; toc: string }

const cache = new Map<string, DocData | Promise<DocData>>()

/**
 * Runs before the first render. The server takes every page from the build. The
 * browser takes the page it is on from the page itself, so the article is never
 * sent a second time as JavaScript.
 */
export async function primeDocs() {
  if (import.meta.env.SSR) {
    const { default: docs } = await import("virtual:docs-content")
    for (const [slug, data] of Object.entries(docs)) cache.set(slug, data)
    return
  }
  const body = document.getElementById("doc-body")
  const slug = body?.dataset.slug
  if (slug) cache.set(slug, { html: body.innerHTML, toc: document.getElementById("doc-toc")?.innerHTML ?? "" })
}

/** The HTML of one page, for the search preview and the dev server. */
export function loadDoc(slug: string): Promise<DocData> {
  const cached = cache.get(slug)
  if (cached) return Promise.resolve(cached)
  const request = fetch(`/docs-data/${slug}.json`).then((response) => {
    if (!response.ok) throw new Error(`No doc data for ${slug}`)
    return response.json() as Promise<DocData>
  })
  cache.set(slug, request)
  request.then(
    (data) => cache.set(slug, data),
    () => cache.delete(slug),
  )
  return request
}

export function useDoc(slug: string): DocData {
  const cached = cache.get(slug)
  if (cached && !(cached instanceof Promise)) return cached
  return use(cached ?? loadDoc(slug))
}
