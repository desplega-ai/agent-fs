import { Menu, Search, X } from "lucide-react"
import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react"

import { DOC_METADATA, DOC_SECTIONS } from "@/content/doc-metadata"
import { Header } from "@/site/Header"
import { LINKS } from "@/site/links"
import { Mark } from "@/site/Mark"
import { revealIn } from "./article"
import { SearchDialog } from "./SearchDialog"
import "./docs.css"

const SCROLL_KEY = "agent-fs:docs-nav-scroll"

function DocsNav({ slug }: { slug?: string }) {
  return (
    <nav aria-label="Documentation" className="docs-nav">
      {DOC_SECTIONS.map((section) => (
        <section key={section}>
          <h2>{section}</h2>
          <ul>
            {DOC_METADATA.filter((doc) => doc.section === section).map((doc) => (
              <li key={doc.slug}>
                <a href={`/docs/${doc.slug}`} aria-current={doc.slug === slug ? "page" : undefined}>
                  {doc.title}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </nav>
  )
}

function savedScroll() {
  try {
    return Number(sessionStorage.getItem(SCROLL_KEY)) || 0
  } catch {
    return 0
  }
}

function saveScroll(top: number) {
  try {
    sessionStorage.setItem(SCROLL_KEY, String(top))
  } catch {
    // Storage can be off. The column then starts at the top on every page.
  }
}

/** The left column. It keeps its scroll position from page to page. */
function Sidebar({ slug }: { slug?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    element.scrollTop = savedScroll()
    const current = element.querySelector<HTMLElement>('[aria-current="page"]')
    if (current) revealIn(element, current)
    const save = () => saveScroll(element.scrollTop)
    element.addEventListener("scroll", save, { passive: true })
    return () => element.removeEventListener("scroll", save)
  }, [])
  return (
    <div ref={ref} className="docs-sidebar">
      <DocsNav slug={slug} />
    </div>
  )
}

function PhoneMenu({ slug }: { slug?: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  return (
    <>
      <button type="button" className="head-icon docs-menu-button" aria-label="Open the docs menu" onClick={() => ref.current?.showModal()}>
        <Menu aria-hidden="true" />
      </button>
      <dialog
        ref={ref}
        className="docs-menu"
        aria-label="Docs menu"
        onClick={(event) => {
          // A link closes it too, because the back button shows the page as the reader left it.
          if (event.target === event.currentTarget || (event.target as Element).closest("a")) event.currentTarget.close()
        }}
      >
        <div>
          <div className="docs-menu-top">
            <a className="head-brand" href="/">
              <Mark /> agent-fs
            </a>
            <button type="button" className="head-icon" aria-label="Close the menu" onClick={() => ref.current?.close()}>
              <X aria-hidden="true" />
            </button>
          </div>
          <DocsNav slug={slug} />
        </div>
      </dialog>
    </>
  )
}

function useShortcut() {
  return useSyncExternalStore(
    () => () => {},
    () => (/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"),
    () => "⌘K",
  )
}

export function DocsFrame({ slug, menu = true, children }: { slug?: string; menu?: boolean; children: ReactNode }) {
  const shortcut = useShortcut()
  const openSearch = useRef<() => void>(() => {})

  return (
    <div className="docs">
      <Header
        part={
          <a className="head-part" href="/docs">
            Docs
          </a>
        }
        skip={{ href: "#content", label: "Skip to the content" }}
        links={
          <a className="head-link docs-app-link" href={LINKS.live} target="_blank" rel="noopener">
            Web app
          </a>
        }
        end={<PhoneMenu slug={slug} />}
      >
        <button type="button" className="docs-search-button" aria-label="Search the docs" onClick={() => openSearch.current()}>
          <Search aria-hidden="true" />
          <span>Search the docs</span>
          <kbd>{shortcut}</kbd>
        </button>
      </Header>
      <div className="docs-body">
        {menu && <Sidebar slug={slug} />}
        {children}
      </div>
      <SearchDialog
        onReady={(open) => {
          openSearch.current = open
        }}
      />
    </div>
  )
}
