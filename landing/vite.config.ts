import { copyFileSync } from "node:fs"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import "vite-react-ssg"
import { docsPlugin } from "./docs-engine/plugin"
import { PRERENDER_ROUTES, renderHeadTags } from "./src/seo"

export default defineConfig({
  plugins: [react(), tailwindcss(), docsPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  ssgOptions: {
    dirStyle: "nested",
    includedRoutes: () => [...PRERENDER_ROUTES],
    onPageRendered(route, html) {
      return html.replace(/<title>[\s\S]*?<\/title>/, renderHeadTags(route))
    },
    onFinished(outDir) {
      // Vercel serves /404.html for an address that does not exist.
      copyFileSync(path.join(outDir, "404/index.html"), path.join(outDir, "404.html"))
    },
  },
})
