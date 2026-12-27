// The extension is for middleware.ts, which Vercel compiles as a Node module.
import { DOC_METADATA } from "./content/doc-metadata.js"

const SITE_URL = "https://agent-fs.dev"
const SITE_NAME = "agent-fs"
export const HOME_TITLE = "agent-fs: a shared drive for AI agents"
export const HOME_DESCRIPTION =
  "One agent writes a report, another one finds it and continues the work. You see who changed every file. Self-hosted and open source."
const OG_IMAGE = `${SITE_URL}/og.png`

export type RouteSeo = {
  title: string
  description: string
  canonical: string
  ogType: "website" | "article"
  /** The 404 has no address of its own. */
  noindex?: boolean
  updated?: string
}

export const PRERENDER_ROUTES = ["/", "/docs", ...DOC_METADATA.map((doc) => `/docs/${doc.slug}`), "/404"]

export function getRouteSeo(route: string): RouteSeo {
  const normalized = route.replace(/\/$/, "") || "/"

  if (normalized === "/docs") {
    return {
      title: "agent-fs docs",
      description: "Set up agent-fs, connect your agents, share a drive, and look up every operation. Searchable, and also plain Markdown.",
      canonical: `${SITE_URL}/docs`,
      ogType: "website",
    }
  }

  const doc = DOC_METADATA.find((entry) => normalized === `/docs/${entry.slug}`)
  if (doc) {
    return {
      title: `${doc.title} | agent-fs docs`,
      description: doc.summary.replace(/`/g, ""),
      canonical: `${SITE_URL}/docs/${doc.slug}`,
      ogType: "article",
      updated: doc.updated,
    }
  }

  if (normalized !== "/") return { title: "File not found | agent-fs", description: "There is no page at this address.", canonical: SITE_URL, ogType: "website", noindex: true }

  return { title: HOME_TITLE, description: HOME_DESCRIPTION, canonical: SITE_URL, ogType: "website" }
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function metaTag(name: string, content: string) {
  return `<meta name="${name}" content="${escapeHtml(content)}" />`
}

function propertyTag(property: string, content: string) {
  return `<meta property="${property}" content="${escapeHtml(content)}" />`
}

export function renderHeadTags(route: string) {
  const seo = getRouteSeo(route)
  if (seo.noindex) return [`<title>${escapeHtml(seo.title)}</title>`, metaTag("description", seo.description), metaTag("robots", "noindex")].join("\n    ")
  const alternateMarkdown =
    seo.canonical === SITE_URL
      ? `${SITE_URL}/md/index.md`
      : seo.canonical.startsWith(`${SITE_URL}/docs/`)
        ? `${seo.canonical}.md`
        : null
  const jsonLd =
    seo.ogType === "article"
      ? `\n    <script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "TechArticle",
          headline: seo.title.replace(" | agent-fs docs", ""),
          description: seo.description,
          url: seo.canonical,
          dateModified: seo.updated,
          inLanguage: "en",
          isPartOf: { "@type": "WebSite", name: SITE_NAME, url: SITE_URL },
        }).replace(/</g, "\\u003c")}</script>`
      : ""

  return [
    `<title>${escapeHtml(seo.title)}</title>`,
    metaTag("description", seo.description),
    `<link rel="canonical" href="${escapeHtml(seo.canonical)}" />`,
    alternateMarkdown
      ? `<link rel="alternate" type="text/markdown" href="${escapeHtml(alternateMarkdown)}" />`
      : "",
    propertyTag("og:type", seo.ogType),
    propertyTag("og:title", seo.title),
    propertyTag("og:description", seo.description),
    propertyTag("og:url", seo.canonical),
    propertyTag("og:site_name", SITE_NAME),
    propertyTag("og:image", OG_IMAGE),
    propertyTag("og:image:width", "1200"),
    propertyTag("og:image:height", "630"),
    metaTag("twitter:card", "summary_large_image"),
    metaTag("twitter:title", seo.title),
    metaTag("twitter:description", seo.description),
    metaTag("twitter:image", OG_IMAGE),
  ]
    .filter(Boolean)
    .join("\n    ") + jsonLd
}
