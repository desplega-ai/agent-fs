import { ViteReactSSG, type RouteRecord } from "vite-react-ssg"

import { DOC_METADATA } from "@/content/doc-metadata"
import { primeDocs } from "@/docs/doc-data"
import "./index.css"
import "./site/site.css"

export const routes: RouteRecord[] = [
  { path: "/", lazy: () => import("@/landing"), entry: "src/landing/index.tsx" },
  { path: "/docs", lazy: () => import("@/docs/DocsHome"), entry: "src/docs/DocsHome.tsx" },
  {
    path: "/docs/:slug",
    lazy: () => import("@/docs/DocPage"),
    entry: "src/docs/DocPage.tsx",
    getStaticPaths: () => DOC_METADATA.map((doc) => `docs/${doc.slug}`),
  },
  { path: "/404", lazy: () => import("@/site/NotFound"), entry: "src/site/NotFound.tsx" },
  { path: "*", lazy: () => import("@/site/NotFound"), entry: "src/site/NotFound.tsx" },
]

export const createRoot = ViteReactSSG({ routes, basename: import.meta.env.BASE_URL }, primeDocs)
