// Writes the files that agents and search engines read, before every build:
//
//   public/docs/<slug>.md      each docs page as Markdown, at its own address
//   public/docs/**             the docs folder as it is, for old links and openapi.json
//   public/md/index.md         the home page as Markdown
//   public/llms.txt            the index of the docs
//   public/sitemap.xml, .md    every page
//
// The page list is src/content/doc-metadata.ts. `middleware.ts` serves the home
// page and llms.txt from content/markdown.ts too, by content negotiation.

import { cp, mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { LANDING } from "../content/landing.js"
import { INDEX_MD, LLMS_TXT } from "../content/markdown.js"
import { readMarkdown, readSpec, REPO_ROOT, SPEC_PATH } from "../docs-engine/library"
import { DOC_METADATA, DOC_SECTIONS } from "../src/content/doc-metadata"

const SITE = "https://agent-fs.dev"
const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public")
const docsDir = path.join(publicDir, "docs")

await rm(docsDir, { recursive: true, force: true })
await cp(path.join(REPO_ROOT, "docs"), docsDir, { recursive: true })
await mkdir(path.join(publicDir, "md"), { recursive: true })

const slugBySource = new Map(DOC_METADATA.map((doc) => [doc.sourcePath, doc.slug]))

/** A page is published at /docs/<slug>.md, not at its path in the repository, so its relative links get full addresses. */
function withFullLinks(markdown: string, sourcePath: string) {
  return markdown.replace(/\]\((?![a-z][a-z0-9+.-]*:|[#/])([^)\s#]+)/gi, (_, target: string) => {
    const file = path.posix.join(path.posix.dirname(sourcePath), target)
    // The operations page is made from the spec, but a link to the spec means the file.
    const slug = file === SPEC_PATH ? undefined : slugBySource.get(file)
    // public/docs/ is a copy of docs/.
    return `](${slug ? `${SITE}/docs/${slug}.md` : file.startsWith("docs/") ? `${SITE}/${file}` : `https://github.com/desplega-ai/agent-fs/blob/main/${file}`}`
  })
}

const spec = await readSpec()
await Promise.all(
  DOC_METADATA.map(async (doc) => {
    await writeFile(path.join(docsDir, `${doc.slug}.md`), withFullLinks(await readMarkdown(doc.sourcePath, spec), doc.sourcePath))
  }),
)

const newest = DOC_METADATA.map((doc) => doc.updated).sort().at(-1)!
const urls = [
  { loc: `${SITE}/`, lastmod: LANDING.updated, priority: "1.0" },
  { loc: `${SITE}/docs`, lastmod: newest, priority: "0.9" },
  ...DOC_METADATA.map((doc) => ({ loc: `${SITE}/docs/${doc.slug}`, lastmod: doc.updated, priority: "0.8" })),
]
const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((url) => `  <url>\n    <loc>${url.loc}</loc>\n    <lastmod>${url.lastmod}</lastmod>\n    <priority>${url.priority}</priority>\n  </url>`).join("\n")}
</urlset>
`

const sitemapMd = `# Sitemap of agent-fs.dev

The same pages as [sitemap.xml](${SITE}/sitemap.xml). Add \`.md\` to the address of a docs page to read it as Markdown.

- [Home](${SITE}/), as Markdown: [/md/index.md](${SITE}/md/index.md)
- [Docs](${SITE}/docs), as an index for agents: [/llms.txt](${SITE}/llms.txt)
- [Instructions for agents](${SITE}/AGENTS.md)
${DOC_SECTIONS.map(
  (section) =>
    `\n## ${section}\n\n${DOC_METADATA.filter((doc) => doc.section === section)
      .map((doc) => `- [${doc.title}](${SITE}/docs/${doc.slug}): ${doc.summary}`)
      .join("\n")}`,
).join("\n")}
`

const files: [string, string][] = [
  ["md/index.md", INDEX_MD],
  ["llms.txt", LLMS_TXT],
  ["sitemap.xml", sitemapXml],
  ["sitemap.md", sitemapMd],
]
for (const [file, contents] of files) await writeFile(path.join(publicDir, file), contents)
console.log(`wrote ${DOC_METADATA.length} docs pages and ${files.map(([file]) => file).join(", ")} to public/`)
