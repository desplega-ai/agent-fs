import { type RefObject, useEffect, useState } from "react"

import { paintMatches, takeTerms } from "./highlight-matches"

const TAB_KEY = "agent-fs:docs-tab"

/** Show the CLI, MCP or HTTP form in every example at once. */
function chooseTab(root: HTMLElement, name: string) {
  for (const figure of root.querySelectorAll<HTMLElement>("figure.tabs")) {
    const tabs = [...figure.querySelectorAll<HTMLElement>('[role="tab"]')]
    if (!tabs.some((tab) => tab.dataset.tab === name)) continue
    for (const tab of tabs) {
      const chosen = tab.dataset.tab === name
      tab.setAttribute("aria-selected", String(chosen))
      tab.tabIndex = chosen ? 0 : -1
    }
    for (const panel of figure.querySelectorAll<HTMLElement>('[role="tabpanel"]')) panel.hidden = panel.dataset.tab !== name
  }
}

function saveTab(name: string) {
  try {
    localStorage.setItem(TAB_KEY, name)
  } catch {
    // Storage can be off. The choice then lasts for this page.
  }
}

function savedTab() {
  try {
    return localStorage.getItem(TAB_KEY)
  } catch {
    return null
  }
}

/** The compiled HTML has no scripts. This gives its copy buttons and tabs a job. */
export function useArticle(ref: RefObject<HTMLElement | null>, slug: string) {
  const [marks, setMarks] = useState<string[]>([])

  useEffect(() => {
    const root = ref.current
    if (!root) return
    const saved = savedTab()
    if (saved) chooseTab(root, saved)

    const pick = (tab: HTMLElement) => {
      const before = tab.getBoundingClientRect().top
      chooseTab(root, tab.dataset.tab!)
      saveTab(tab.dataset.tab!)
      // Examples above can change height. Keep the clicked one in place.
      window.scrollBy({ top: tab.getBoundingClientRect().top - before, behavior: "instant" })
    }

    const onClick = async (event: MouseEvent) => {
      const target = event.target as HTMLElement
      const tab = target.closest<HTMLElement>('[role="tab"]')
      if (tab) return pick(tab)
      const button = target.closest<HTMLButtonElement>("[data-copy]")
      if (!button) return
      const code = button.closest("figure")?.querySelector<HTMLElement>("pre:not([hidden]) code")
      try {
        await navigator.clipboard.writeText(code?.textContent ?? "")
        button.textContent = "Copied"
      } catch {
        button.textContent = "Copy failed"
      }
      // The label would hide the answer from a screen reader.
      button.removeAttribute("aria-label")
      window.setTimeout(() => {
        button.textContent = "Copy"
        button.setAttribute("aria-label", "Copy code")
      }, 1800)
    }

    const onKey = (event: KeyboardEvent) => {
      const tab = (event.target as HTMLElement).closest<HTMLElement>('[role="tab"]')
      if (!tab || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return
      const tabs = [...tab.parentElement!.querySelectorAll<HTMLElement>('[role="tab"]')]
      const next = tabs[(tabs.indexOf(tab) + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length]
      pick(next)
      next.focus()
      event.preventDefault()
    }

    root.addEventListener("click", onClick)
    root.addEventListener("keydown", onKey)
    return () => {
      root.removeEventListener("click", onClick)
      root.removeEventListener("keydown", onKey)
    }
  }, [ref, slug])

  // Mark the words of the search that led here.
  useEffect(() => {
    const paint = () => {
      const terms = takeTerms(slug)
      if (!ref.current || terms.length === 0 || !("highlights" in CSS)) return
      paintMatches(ref.current, terms, "search-page")
      setMarks(terms)
    }
    const frame = requestAnimationFrame(paint)
    // A result on the page that is already open only moves to its section.
    window.addEventListener("popstate", paint)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("popstate", paint)
      if ("highlights" in CSS) CSS.highlights.delete("search-page")
    }
  }, [ref, slug])

  const clearMarks = () => {
    if ("highlights" in CSS) CSS.highlights.delete("search-page")
    setMarks([])
  }
  return { marks, clearMarks }
}

/**
 * Scrolls a column so that the element is in view. `scrollIntoView` would also
 * scroll the page, and that stops a jump to a section that is under way.
 */
export function revealIn(column: HTMLElement, element: HTMLElement) {
  const box = column.getBoundingClientRect()
  const { top, bottom } = element.getBoundingClientRect()
  if (top < box.top || bottom > box.bottom) column.scrollTop += top - box.top - box.height / 2
}

/** Marks the section on screen in the table of contents. */
export function useActiveSection(article: RefObject<HTMLElement | null>, toc: RefObject<HTMLElement | null>, slug: string) {
  useEffect(() => {
    const root = article.current
    const nav = toc.current
    if (!root || !nav) return
    const links = [...nav.querySelectorAll<HTMLAnchorElement>("#doc-toc a")]
    const headings = links.map((link) => root.querySelector<HTMLElement>(`#${CSS.escape(decodeURIComponent(link.hash.slice(1)))}`))
    let frame = 0
    let current = -1
    const update = () => {
      frame = 0
      const line = 120
      let next = headings.findLastIndex((heading) => heading && heading.getBoundingClientRect().top <= line)
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4
      if (atEnd) next = headings.length - 1
      if (next === current) return
      links[current]?.removeAttribute("aria-current")
      links[next]?.setAttribute("aria-current", "true")
      if (links[next]) revealIn(nav, links[next])
      current = next
    }
    const schedule = () => {
      frame ||= requestAnimationFrame(update)
    }
    update()
    window.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener("resize", schedule)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
    }
  }, [article, toc, slug])
}
