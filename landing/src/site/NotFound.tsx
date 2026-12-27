import { DocsFrame } from "@/docs/DocsFrame"
import "./not-found.css"

/** 404 */
export function Component() {
  return (
    <DocsFrame>
      <main id="content" className="not-found">
        <img src="/art/search.webp" width={900} height={718} alt="" />
        <div>
          <h1>File not found</h1>
          <p>There is no page at this address. It may have moved.</p>
          <p className="not-found-links">
            <a href="/docs">Search the docs</a>
            <a href="/">Go to the home page</a>
          </p>
        </div>
      </main>
    </DocsFrame>
  )
}
