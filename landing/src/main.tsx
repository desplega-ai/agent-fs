import { createBrowserRouter } from "react-router-dom"
import { ViteReactSSG, type RouteRecord } from "vite-react-ssg"

import { DOC_METADATA } from "@/content/doc-metadata"
import { primeDocs } from "@/docs/doc-data"
import "./index.css"
import "./site/site.css"

export const routes: RouteRecord[] = [
  { path: "/", lazy: () => import("@/landing") },
  { path: "/docs", lazy: () => import("@/docs/DocsHome") },
  {
    path: "/docs/:slug",
    lazy: () => import("@/docs/DocPage"),
    getStaticPaths: () => DOC_METADATA.map((doc) => `docs/${doc.slug}`),
  },
  { path: "/404", lazy: () => import("@/site/NotFound") },
  { path: "*", lazy: () => import("@/site/NotFound") },
]

export const createRoot = ViteReactSSG(
  {
    routes,
    basename: import.meta.env.BASE_URL,
    // The generator gives every route a loader that fetches a file of its build. No page here has data to load, and after
    // the next deploy that file is gone: the back button would then show an error.
    customCreateRouter: (all, options) => createBrowserRouter(all.map((route) => ({ ...route, loader: undefined })), options),
  },
  primeDocs,
)
