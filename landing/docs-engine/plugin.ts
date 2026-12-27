import path from "node:path"
import type { Plugin } from "vite"

import { allDiagrams, DIAGRAM_HELP, diagramHtml, landingDiagrams, readDrawings, saveDrawings } from "./diagrams"
import { buildLibrary, REPO_ROOT, type Library } from "./library"

const CONTENT = "virtual:docs-content"
const RESOLVED = `\0${CONTENT}`
const DIAGRAMS = "virtual:landing-diagrams"
const RESOLVED_DIAGRAMS = `\0${DIAGRAMS}`

/**
 * Compiles docs/*.md at build time.
 *
 * - `virtual:docs-content` has the HTML of every page. Only the server build
 *   imports it: the browser reads the page it is on from the page itself.
 * - `/docs-data/<slug>.json` has the same HTML for the search preview.
 * - `/docs-search.json` has the search records.
 * - `virtual:landing-diagrams` has the HTML of each Mermaid diagram on the landing page, by its code.
 */
export function docsPlugin(): Plugin {
  let library: Promise<Library> | undefined
  const load = () => (library ??= buildLibrary())
  let isBuild = false

  return {
    name: "agent-fs-docs",
    configResolved(config) {
      isBuild = config.command === "build"
    },
    resolveId(id) {
      return id === CONTENT ? RESOLVED : id === DIAGRAMS ? RESOLVED_DIAGRAMS : null
    },
    async load(id) {
      if (id === RESOLVED_DIAGRAMS) {
        const drawings = readDrawings()
        return `export default ${JSON.stringify(Object.fromEntries(landingDiagrams().flatMap((code) => (drawings[code] ? [[code, diagramHtml(drawings[code])]] : []))))}`
      }
      if (id !== RESOLVED) return null
      const { docs } = await load()
      return `export default ${JSON.stringify(Object.fromEntries([...docs].map(([slug, doc]) => [slug, { html: doc.html, toc: doc.toc }])))}`
    },
    async buildStart() {
      const drawings = readDrawings()
      // An old version of the landing page can have a mistake in its diagram. Then the history shows the code.
      const missing = allDiagrams(true).filter((code) => !drawings[code])
      const problems = [...(await load()).problems, ...missing.map((code) => `No drawing for the diagram "${code.split("\n").slice(0, 2).join(" ")}...": ${DIAGRAM_HELP}`)]
      if (problems.length === 0) return
      const message = `Problems in the docs:\n  ${problems.join("\n  ")}`
      if (isBuild) this.error(message)
      else this.warn(message)
    },
    async generateBundle(options) {
      // The server build renders the pages. The files belong to the client build.
      if (this.environment.name !== "client" || options.dir?.includes("ssr")) return
      const { docs, records } = await load()
      this.emitFile({ type: "asset", fileName: "docs-search.json", source: JSON.stringify(records) })
      for (const [slug, doc] of docs) {
        this.emitFile({ type: "asset", fileName: `docs-data/${slug}.json`, source: JSON.stringify({ html: doc.html, toc: doc.toc }) })
      }
    },
    configureServer(server) {
      const watched = [path.join(REPO_ROOT, "docs"), path.join(REPO_ROOT, "skills/agent-fs/SKILL.md")]
      server.watcher.add(watched)
      server.watcher.on("change", (file) => {
        if (!watched.some((entry) => file.startsWith(entry))) return
        library = undefined
        const module = server.moduleGraph.getModuleById(RESOLVED)
        if (module) server.moduleGraph.invalidateModule(module)
        server.ws.send({ type: "full-reload" })
      })
      server.middlewares.use(async (request, response, next) => {
        const url = (request.url ?? "").split("?")[0]
        const slug = /^\/docs-data\/([a-z0-9-]+)\.json$/.exec(url)?.[1]
        if (!slug && url !== "/docs-search.json" && url !== "/__diagrams") return next()
        try {
          if (url === "/__diagrams") {
            if (request.method === "POST") {
              const chunks: Buffer[] = []
              for await (const chunk of request) chunks.push(chunk as Buffer)
              saveDrawings(JSON.parse(Buffer.concat(chunks).toString("utf8")))
              library = undefined
              for (const id of [RESOLVED, RESOLVED_DIAGRAMS]) {
                const module = server.moduleGraph.getModuleById(id)
                if (module) server.moduleGraph.invalidateModule(module)
              }
              response.setHeader("Content-Type", "application/json; charset=utf-8")
              return response.end(JSON.stringify(readDrawings()))
            }
            const all = allDiagrams()
            const drawings = readDrawings()
            response.setHeader("Content-Type", "application/json; charset=utf-8")
            return response.end(JSON.stringify({ all, missing: all.filter((code) => !drawings[code]) }))
          }
          const { docs, records } = await load()
          const doc = slug ? docs.get(slug) : undefined
          const body = slug ? doc && { html: doc.html, toc: doc.toc } : records
          response.statusCode = body ? 200 : 404
          response.setHeader("Content-Type", "application/json; charset=utf-8")
          response.end(JSON.stringify(body ?? null))
        } catch (error) {
          next(error)
        }
      })
    },
  }
}
