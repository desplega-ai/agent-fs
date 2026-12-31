import type { BrowserContext, Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

/** Monaco loads its AMD assets from a CDN. Serve them from the installed package. */
export async function serveMonaco(target: Page | BrowserContext) {
  await target.route("https://cdn.jsdelivr.net/**", async route => {
    const path = new URL(route.request().url()).pathname.split("/min/")[1]
    if (!path) return route.abort()
    const body = await readFile(resolve("node_modules/monaco-editor/min", path))
    await route.fulfill({ body, contentType: path.endsWith(".css") ? "text/css" : "text/javascript" })
  })
}
