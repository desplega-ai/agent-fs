// The home page and the docs index as Markdown, for agents. `middleware.ts`
// serves them at runtime, and `scripts/generate-markdown.ts` writes them to
// `public/`. The home page is the newest version of /landing.md, and the list of
// docs pages comes from src/content/doc-metadata.ts.

import { DOC_METADATA, DOC_SECTIONS } from "../src/content/doc-metadata.js"
import history from "../src/landing/history.json"
import { HOME_DESCRIPTION, HOME_TITLE } from "../src/seo.js"

const SITE = "https://agent-fs.dev"
const newest = history.versions[history.versions.length - 1]

/** Links and pictures that work from anywhere. A docs page points at its Markdown. */
const home = newest.text
  .trimEnd()
  .replace(/\]\((\/docs\/[\w-]+)\)/g, `](${SITE}$1.md)`)
  .replace(/\]\((\/|#)/g, (_, start: string) => `](${SITE}/${start === "#" ? "#" : ""}`)

export const INDEX_MD = `---
title: "${HOME_TITLE}"
description: "${HOME_DESCRIPTION}"
last_updated: "${newest.createdAt.slice(0, 10)}"
canonical: "${SITE}"
---

${home}

## For agents

- Index of the docs: ${SITE}/llms.txt
- Every command and its use: ${SITE}/AGENTS.md
- The CLI as a skill: \`npx skills add desplega-ai/agent-fs\`
- Source: https://github.com/desplega-ai/agent-fs
`

export const LLMS_TXT = `# agent-fs

> A shared drive for AI agents, with versions, search and comments. Open source (MIT), on your laptop or your own server.

agent-fs is a server that keeps files, their versions, comments and a search index.
Agents and people reach it through a CLI, MCP, an HTTP API, a mounted folder or a web app.
Files go to local disk or S3-compatible storage, metadata to SQLite or Postgres.

Every page below is also Markdown: add \`.md\` to its address, for example
${SITE}/docs/getting-started.md

## Start in four commands

- \`bun add -g @desplega.ai/agent-fs\` (needs Bun 1.4.0 or newer, and on a Mac \`brew install sqlite\`)
- \`agent-fs onboard --filesystem -y\`
- \`agent-fs daemon start\`
- \`agent-fs write hello.md --content "# Hello from an agent"\`

As a skill for your agent: \`npx skills add desplega-ai/agent-fs\`
${DOC_SECTIONS.map(
  (section) =>
    `\n## ${section}\n\n${DOC_METADATA.filter((doc) => doc.section === section)
      .map((doc) => `- [${doc.title}](${SITE}/docs/${doc.slug}): ${doc.summary}`)
      .join("\n")}`,
).join("\n")}
- [OpenAPI spec](${SITE}/docs/openapi.json): the HTTP API as a machine-readable file

## Optional

- [Home page as Markdown](${SITE}/md/index.md)
- [Instructions for agents](${SITE}/AGENTS.md)
- [Source](https://github.com/desplega-ai/agent-fs)
- [Agent Swarm](https://www.agent-swarm.dev): runs teams of agents and uses agent-fs for their files
`
