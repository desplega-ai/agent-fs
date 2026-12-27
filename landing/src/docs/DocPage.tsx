import { ChevronLeft, ChevronRight } from "lucide-react"
import { type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from "react"
import { useParams } from "react-router-dom"

import { DOC_METADATA, DOC_SECTIONS, type DocMetadata } from "@/content/doc-metadata"
import { LINKS } from "@/site/links"
import { Component as NotFound } from "@/site/NotFound"
import { useActiveSection, useArticle } from "./article"
import { useDoc } from "./doc-data"
import { DocsFrame } from "./DocsFrame"

const ORDER = DOC_SECTIONS.flatMap((section) => DOC_METADATA.filter((doc) => doc.section === section))

function formatDate(date: string) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
}

/** Ways to take the page to an agent: below the contents, or at the end of the page where there is no room beside it. */
function PageActions({ doc }: { doc: DocMetadata }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle")
  const markdown = `/docs/${doc.slug}.md`
  const ask = encodeURIComponent(`Read https://agent-fs.dev${markdown} and help me with it.`)

  const copy = async () => {
    try {
      const response = await fetch(markdown)
      if (!response.ok) throw new Error(String(response.status))
      await navigator.clipboard.writeText(await response.text())
      setState("copied")
    } catch {
      setState("failed")
    }
    window.setTimeout(() => setState("idle"), 2000)
  }

  return (
    <ul className="page-actions" aria-label="Use this page with an agent">
      <li>
        <button type="button" onClick={copy} aria-live="polite">
          {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy page"}
        </button>
      </li>
      <li>
        <a href={markdown}>View as Markdown</a>
      </li>
      <li>
        <a href={`https://claude.ai/new?q=${ask}`} target="_blank" rel="noopener">
          Ask Claude
        </a>
      </li>
      <li>
        <a href={`https://chatgpt.com/?q=${ask}`} target="_blank" rel="noopener">
          Ask ChatGPT
        </a>
      </li>
    </ul>
  )
}

function Article({ doc }: { doc: DocMetadata }) {
  const { html, toc } = useDoc(doc.slug)
  // The same objects on every render: with a new one, React writes the HTML again, and the marks, tabs and copy buttons in it are lost.
  const bodyHtml = useMemo(() => ({ __html: html }), [html])
  const tocHtml = useMemo(() => ({ __html: toc }), [toc])
  const body = useRef<HTMLDivElement>(null)
  const nav = useRef<HTMLElement>(null)
  const { marks, clearMarks } = useArticle(body, doc.slug)
  useActiveSection(body, nav, doc.slug)
  // The browser goes to the section in the address by itself. On the dev server, the text comes too late for that.
  useEffect(() => {
    if (import.meta.env.DEV && window.location.hash) document.getElementById(decodeURIComponent(window.location.hash.slice(1)))?.scrollIntoView()
  }, [])

  const position = ORDER.findIndex((entry) => entry.slug === doc.slug)
  const previous = ORDER[position - 1]
  const next = ORDER[position + 1]
  // Generated pages have no file to edit by hand.
  const edit = doc.sourcePath.endsWith(".md") ? `${LINKS.github}/edit/main/${doc.sourcePath}` : null

  return (
    <>
      <main id="content" className="docs-article">
        <h1>{doc.title}</h1>
        {/* A page starts with its own first sentence. Only the generated page has none. */}
        {!html.startsWith("<p") && <p className="docs-lede">{doc.summary}</p>}
        {toc && (
          <details className="docs-toc-phone">
            <summary>On this page</summary>
            <ul dangerouslySetInnerHTML={tocHtml} suppressHydrationWarning />
          </details>
        )}
        <div id="doc-body" data-slug={doc.slug} className="prose" ref={body} dangerouslySetInnerHTML={bodyHtml} suppressHydrationWarning />
        <footer>
          <p className="docs-updated">
            Updated {formatDate(doc.updated)}
            {edit && (
              <a href={edit} target="_blank" rel="noopener">
                Edit this page
              </a>
            )}
          </p>
          <PageActions doc={doc} />
          <nav aria-label="Previous and next page" className="docs-pager">
            {previous && (
              <a href={`/docs/${previous.slug}`} rel="prev">
                <ChevronLeft aria-hidden="true" />
                <span>Previous</span>
                <strong>{previous.title}</strong>
              </a>
            )}
            {next && (
              <a href={`/docs/${next.slug}`} rel="next">
                <span>Next</span>
                <strong>{next.title}</strong>
                <ChevronRight aria-hidden="true" />
              </a>
            )}
          </nav>
        </footer>
        {marks.length > 0 && (
          <button type="button" className="docs-marks" onClick={clearMarks}>
            Clear the search marks
          </button>
        )}
      </main>
      <aside className="docs-toc" aria-label="About this page" ref={nav}>
        {toc && (
          <nav aria-label="On this page">
            <h2>On this page</h2>
            <ul id="doc-toc" dangerouslySetInnerHTML={tocHtml} suppressHydrationWarning />
          </nav>
        )}
        <PageActions doc={doc} />
      </aside>
    </>
  )
}

/**
 * Only the dev server loads the text of a page after the first render. A build has it from the start. With a Suspense
 * there, React would hide a long page in the HTML until a script runs.
 */
function Loading({ children }: { children: ReactNode }) {
  return import.meta.env.DEV ? <Suspense fallback={<main id="content" className="docs-article" />}>{children}</Suspense> : children
}

export function Component() {
  const { slug = "" } = useParams()
  const doc = DOC_METADATA.find((entry) => entry.slug === slug)
  if (!doc) return <NotFound />
  return (
    <DocsFrame slug={slug}>
      <Loading>
        <Article key={slug} doc={doc} />
      </Loading>
    </DocsFrame>
  )
}
