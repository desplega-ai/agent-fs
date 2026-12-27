// The home page and the docs index as Markdown, for agents. `middleware.ts`
// serves them at runtime, and `scripts/generate-markdown.ts` writes them to
// `public/`. The home page is the newest version of /landing.md, and the list of
// docs pages comes from src/content/doc-metadata.ts.

import { DOC_METADATA, DOC_SECTIONS } from "../src/content/doc-metadata.js"
import { HOME_DESCRIPTION, HOME_TITLE } from "../src/seo.js"
import { LANDING } from "./landing.js"

const SITE = "https://agent-fs.dev"

/** Links and pictures that work from anywhere. A docs page points at its Markdown. */
const home = LANDING.text
  .trimEnd()
  .replace(/\]\((\/docs\/[\w-]+)\)/g, `](${SITE}$1.md)`)
  .replace(/\]\((\/|#)/g, (_, start: string) => `](${SITE}/${start === "#" ? "#" : ""}`)

export const INDEX_MD = `---
title: "${HOME_TITLE}"
description: "${HOME_DESCRIPTION}"
last_updated: "${LANDING.updated}"
canonical: "${SITE}"
---

${home}

## For agents

- Index of the docs: ${SITE}/llms.txt
- Every command and flag: ${SITE}/docs/cli.md
- Short instructions for agents: ${SITE}/AGENTS.md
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
- \`agent-fs onboard --filesystem -y\` (not on a machine that already uses agent-fs: it replaces the storage settings and can delete saved keys)
- \`EMBEDDING_PROVIDER=local agent-fs daemon start\` (keeps the text of your files on this machine, also when OPENAI_API_KEY or GEMINI_API_KEY is set)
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
