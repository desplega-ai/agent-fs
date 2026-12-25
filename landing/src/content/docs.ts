import cliReference from "../../../skills/agent-fs/SKILL.md?raw"
import apiReference from "../../../docs/api-reference.md?raw"
import deployment from "../../../docs/deployment.md?raw"
import fuseCompat from "../../../docs/fuse-compat.md?raw"
import fuseMount from "../../../docs/fuse-mount.md?raw"
import fuseTroubleshooting from "../../../docs/fuse-troubleshooting.md?raw"
import gettingStarted from "../../../docs/getting-started.md?raw"
import mcpSetup from "../../../docs/mcp-setup.md?raw"
import mountingOverview from "../../../docs/mounting/README.md?raw"
import mountingE2b from "../../../docs/mounting/e2b.md?raw"
import mountingHetzner from "../../../docs/mounting/hetzner.md?raw"
import mountingSprite from "../../../docs/mounting/sprite.md?raw"
import observability from "../../../docs/observability.md?raw"
import postgres from "../../../docs/postgres.md?raw"
import sqlQueries from "../../../docs/sql.md?raw"
import telemetry from "../../../docs/telemetry.md?raw"
import webhooks from "../../../docs/webhooks.md?raw"
import { DOC_METADATA, DOC_SECTIONS, getDocMetadataBySlug, type DocMetadata } from "./doc-metadata"

export type DocEntry = DocMetadata & {
  markdown: string
}

const MARKDOWN_BY_SLUG: Record<string, string> = {
  "getting-started": gettingStarted,
  // The skill file's frontmatter is for agents that load it, not for readers.
  cli: cliReference.replace(/^---[\s\S]*?\n---\n+/, ""),
  "api-reference": apiReference,
  "mcp-setup": mcpSetup,
  deployment,
  postgres,
  sql: sqlQueries,
  telemetry,
  observability,
  webhooks,
  "fuse-mount": fuseMount,
  "fuse-compat": fuseCompat,
  "fuse-troubleshooting": fuseTroubleshooting,
  mounting: mountingOverview,
  "mounting-sprite": mountingSprite,
  "mounting-e2b": mountingE2b,
  "mounting-hetzner": mountingHetzner,
}

export const DOCS: DocEntry[] = DOC_METADATA.map((doc) => ({
  ...doc,
  markdown: MARKDOWN_BY_SLUG[doc.slug],
}))

export function getDocBySlug(slug: string | undefined): DocEntry {
  const metadata = getDocMetadataBySlug(slug)
  return DOCS.find((doc) => doc.slug === metadata.slug) ?? DOCS[0]
}

export { DOC_SECTIONS }
