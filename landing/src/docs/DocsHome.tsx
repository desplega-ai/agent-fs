import { useSyncExternalStore } from "react"

import { DOC_METADATA, DOC_SECTIONS } from "@/content/doc-metadata"
import { useCopy } from "@/site/hooks"
import { DocsFrame } from "./DocsFrame"
import { SearchPanel } from "./SearchPanel"

const FOR_AGENTS = [
  { label: "Index of these docs", value: "https://agent-fs.dev/llms.txt" },
  { label: "Any page as Markdown", value: "https://agent-fs.dev/docs/getting-started.md" },
  { label: "The CLI as a skill", value: "npx skills add desplega-ai/agent-fs" },
]

function CopyLine({ label, value }: { label: string; value: string }) {
  const [state, copy] = useCopy(value)
  return (
    <li>
      <span>{label}</span>
      <code>{value}</code>
      <button type="button" onClick={copy} aria-label={state === "idle" ? `Copy: ${label}` : undefined} aria-live="polite">
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy"}
      </button>
    </li>
  )
}

function Directory() {
  return (
    <>
      <nav className="docs-directory" aria-label="All pages">
        {DOC_SECTIONS.map((section) => (
          <section key={section}>
            <h2>{section}</h2>
            <ul>
              {DOC_METADATA.filter((doc) => doc.section === section).map((doc) => (
                <li key={doc.slug}>
                  <a href={`/docs/${doc.slug}`}>{doc.title}</a>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </nav>
      <section className="docs-for-agents">
        <h2>For your agent</h2>
        <ul>
          {FOR_AGENTS.map((line) => (
            <CopyLine key={line.value} {...line} />
          ))}
        </ul>
      </section>
    </>
  )
}

/** `/docs?q=…` opens the page with that search. Typing changes the address, so this is read once, before the first letter. */
const ASKED = import.meta.env.SSR ? "" : (new URLSearchParams(window.location.search).get("q") ?? "")

function useQueryParam() {
  return useSyncExternalStore(
    () => () => {},
    () => ASKED,
    () => "",
  )
}

export function Component() {
  const asked = useQueryParam()
  return (
    <DocsFrame menu={false}>
      <main id="content" className="docs-home">
        <h1>Docs</h1>
        <SearchPanel
          key={asked ? "asked" : "empty"}
          initialQuery={asked}
          empty={<Directory />}
          onQuery={(query) => {
            const url = new URL(window.location.href)
            if (query) url.searchParams.set("q", query)
            else url.searchParams.delete("q")
            window.history.replaceState(window.history.state, "", url)
          }}
        />
      </main>
    </DocsFrame>
  )
}
