import { CornerDownLeft, Search, X } from "lucide-react"
import { type ReactNode, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react"

import { LINKS } from "@/site/links"
import { loadDoc } from "./doc-data"
import { paintMatches, rememberTerms, sectionOf } from "./highlight-matches"
import { excerpt, highlightPieces, searchDocs, type DocsIndex, type SearchHit } from "./search-core"
import { loadIndex } from "./search-index"

const TRY = ["install", "claude code", "signed url", "revert", "webhook signature", "query a csv", "postgres"]

const FILTERS = [
  { id: "all", label: "Everything" },
  { id: "guides", label: "Guides" },
  { id: "operations", label: "Operations" },
  { id: "reference", label: "Reference" },
] as const
type Filter = (typeof FILTERS)[number]["id"]

function filterOf(hit: SearchHit): Exclude<Filter, "all"> {
  if (hit.slug === "operations") return "operations"
  return hit.group === "Reference" ? "reference" : "guides"
}

function hrefOf(hit: SearchHit) {
  return `/docs/${hit.slug}${hit.anchor ? `#${hit.anchor}` : ""}`
}

function Marked({ text, terms }: { text: string; terms: string[] }) {
  // Each piece has its own element. Page translation replaces bare text, and React could then not remove it.
  return highlightPieces(text, terms).map((piece, i) => (piece.hit ? <mark key={i}>{piece.text}</mark> : <span key={i}>{piece.text}</span>))
}

/** The section behind the selected result, as it looks on its page. */
function Preview({ hit }: { hit: SearchHit }) {
  const ref = useRef<HTMLDivElement>(null)
  const [html, setHtml] = useState<string | null>(null)
  const { slug, anchor, terms } = hit

  useEffect(() => {
    let current = true
    loadDoc(slug).then(
      (doc) => current && setHtml(sectionOf(doc.html, anchor)),
      () => current && setHtml(""),
    )
    return () => {
      current = false
    }
  }, [slug, anchor])

  useEffect(() => {
    if (html === null || !ref.current) return
    ref.current.scrollTop = 0
    return paintMatches(ref.current, terms, "search-preview")
  }, [html, terms])

  return (
    <div className="search-preview" ref={ref} tabIndex={0} role="region" aria-label="Preview of the result">
      {html !== null && <div className="prose" inert dangerouslySetInnerHTML={{ __html: html }} />}
    </div>
  )
}

type Props = {
  autoFocus?: boolean
  /** Shown while the field is empty. */
  empty?: ReactNode
  /** Called when the reader leaves for a result, or closes the panel. */
  onLeave?: () => void
  initialQuery?: string
  onQuery?: (query: string) => void
}

export function SearchPanel({ autoFocus = false, empty, onLeave, initialQuery = "", onQuery }: Props) {
  const id = useId()
  const [query, setQuery] = useState(initialQuery)
  const [filter, setFilter] = useState<Filter>("all")
  const [selected, setSelected] = useState(0)
  const [ready, setReady] = useState<DocsIndex | null>(null)
  const [failed, setFailed] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const settled = useDeferredValue(query)

  // A search that could not load works again as soon as a later try succeeds.
  const load = useCallback(() => {
    loadIndex().then(
      (index) => {
        setReady(index)
        setFailed(false)
      },
      () => setFailed(true),
    )
  }, [])

  useEffect(() => {
    if (autoFocus || initialQuery) load()
  }, [autoFocus, initialQuery, load])

  // The docs home has the field in its HTML. Search for what the reader typed before this script ran.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const typed = input.current?.value
      if (!typed) return
      setQuery(typed)
      onQuery?.(typed)
      load()
    })
    return () => cancelAnimationFrame(frame)
  }, [load, onQuery])

  const { hits, counts, shown } = useMemo((): { hits: SearchHit[]; counts: Record<Filter, number> | null; shown: Filter } => {
    if (!ready || !settled.trim()) return { hits: [], counts: null, shown: filter }
    const all = searchDocs(ready, settled, 40)
    const tally: Record<Filter, number> = { all: all.length, guides: 0, operations: 0, reference: 0 }
    for (const hit of all) tally[filterOf(hit)]++
    // The filter of the last search can have no results in this one.
    const shown = tally[filter] ? filter : "all"
    return { hits: all.filter((hit) => shown === "all" || filterOf(hit) === shown), counts: tally, shown }
  }, [ready, settled, filter])

  const active = hits[Math.min(selected, hits.length - 1)]

  const change = (value: string) => {
    setQuery(value)
    setSelected(0)
    onQuery?.(value)
    if (!ready) load()
  }

  const move = (step: number) => {
    if (hits.length === 0) return
    const next = (Math.min(selected, hits.length - 1) + step + hits.length) % hits.length
    setSelected(next)
    list.current?.children[next]?.scrollIntoView({ block: "nearest" })
  }

  // A new tab has its own session storage. It cannot read the words, and the open page must not take them.
  const leave = (hit: SearchHit, newTab: boolean) => {
    if (!newTab) rememberTerms(hit.slug, hit.terms)
    onLeave?.()
  }

  const searching = query.trim().length > 0
  const found = !counts ? "" : counts.all === 0 ? "Nothing found" : counts.all === 40 ? "40 or more results" : counts.all === 1 ? "1 result" : `${counts.all} results`
  return (
    <div className="search" data-searching={searching || undefined}>
      <p className="unseen" role="status">
        {!searching ? "" : failed ? "The search could not load." : found}
      </p>
      <div className="search-field">
        <Search aria-hidden="true" />
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label="Search the docs"
          aria-expanded={hits.length > 0}
          aria-controls={`${id}-list`}
          aria-activedescendant={active ? `${id}-${hits.indexOf(active)}` : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          autoFocus={autoFocus}
          placeholder="Search the docs"
          value={query}
          onFocus={load}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => {
            // With an input method, Enter and the arrow keys choose the letters. Safari says so only with the key code 229.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === "ArrowDown") move(1)
            else if (event.key === "ArrowUp") move(-1)
            else if (event.key === "Enter" && active) {
              const newTab = event.metaKey || event.ctrlKey
              leave(active, newTab)
              if (newTab) window.open(hrefOf(active), "_blank", "noopener")
              else window.location.assign(hrefOf(active))
            } else if (event.key === "Escape" && !onLeave && query) change("")
            else return
            event.preventDefault()
          }}
        />
        {searching && (
          <button
            type="button"
            className="head-icon"
            aria-label="Clear the search"
            onClick={() => {
              change("")
              input.current?.focus()
            }}
          >
            <X aria-hidden="true" />
          </button>
        )}
        {onLeave && (
          <button type="button" className="search-close" onClick={onLeave}>
            Close
          </button>
        )}
      </div>

      {!searching &&
        (empty ?? (
          <Suggestions
            onPick={(word) => {
              change(word)
              input.current?.focus()
            }}
          />
        ))}

      {searching && failed && (
        <p className="search-note">The search could not load. Check your connection and type again.</p>
      )}

      {searching && !failed && counts && counts.all === 0 && (
        <div className="search-note">
          <p>
            Nothing in the docs matches <strong>{query.trim()}</strong>.
          </p>
          <p>
            Try fewer words or another word, <a href={`${LINKS.github}/issues?q=${encodeURIComponent(query)}`}>search the issues on GitHub</a>, or{" "}
            <a href={LINKS.discord}>ask on Discord</a>.
          </p>
        </div>
      )}

      {searching && counts && counts.all > 0 && (
        <>
          <div className="search-filters" role="group" aria-label="Show">
            {FILTERS.map(({ id: value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={shown === value}
                disabled={counts[value] === 0}
                onClick={() => {
                  setFilter(value)
                  setSelected(0)
                  input.current?.focus()
                }}
              >
                {label} <span>{counts[value]}</span>
              </button>
            ))}
          </div>
          <div className="search-results">
            <ul id={`${id}-list`} role="listbox" aria-label="Results" ref={list}>
              {hits.map((hit, position) => (
                <li key={hit.id} role="presentation">
                  <a id={`${id}-${position}`} role="option" aria-selected={hit === active} href={hrefOf(hit)} tabIndex={-1} onPointerMove={() => hit !== active && setSelected(position)} onClick={(event) => leave(hit, event.metaKey || event.ctrlKey || event.shiftKey)}>
                    <span className="search-title">
                      <Marked text={hit.title} terms={hit.terms} />
                    </span>
                    <span className="search-trail">{hit.kind === "page" ? hit.group : [hit.page, ...hit.trail].join(" / ")}</span>
                    <span className="search-excerpt">
                      <Marked text={excerpt(hit, hit.terms)} terms={hit.terms} />
                    </span>
                  </a>
                </li>
              ))}
            </ul>
            {active && <Preview hit={active} />}
          </div>
          <div className="search-foot">
            <span>
              <kbd>↑</kbd> <kbd>↓</kbd> to choose
            </span>
            <span>
              <kbd>
                <CornerDownLeft aria-label="Enter" />
              </kbd>{" "}
              to open
            </span>
            {onLeave && (
              <span>
                <kbd>Esc</kbd> to close
              </span>
            )}
            <span className="search-count">{found}</span>
          </div>
        </>
      )}
    </div>
  )
}

function Suggestions({ onPick }: { onPick: (query: string) => void }) {
  return (
    <div className="search-try">
      <p>Try</p>
      <ul>
        {TRY.map((word) => (
          <li key={word}>
            <button type="button" onClick={() => onPick(word)}>
              {word}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
