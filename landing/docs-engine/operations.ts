// The operations page: every operation once, with its CLI, MCP and HTTP form.
// Names, parameters and descriptions come from docs/openapi.json, which CI
// keeps equal to the op registry. The CLI form, the group and the example are
// written here, because the spec does not have them.

type JsonSchema = {
  type?: string | string[]
  description?: string
  enum?: unknown[]
  const?: unknown
  items?: JsonSchema
  anyOf?: JsonSchema[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  default?: unknown
}

export type OpenApiSpec = {
  info: { version: string }
  paths: Record<string, { post?: { requestBody?: { content: Record<string, { schema: { oneOf: (JsonSchema & { title: string })[] } }> } } }>
}

type OpInfo = {
  group: (typeof GROUPS)[number]["name"]
  /** One short sentence. The spec text is written for agents and is long. */
  summary: string
  /** Usage line without `agent-fs`, or null when the CLI has no command for it. */
  cli: string | null
  example?: { cli?: string; args: Record<string, unknown> }
  keywords?: string
  /** Replaces the text of the spec where that text is wrong. Remove it when the spec is right. */
  description?: string
}

const GROUPS = [
  { name: "Read and write", intro: "Every write, edit and append makes a new version." },
  { name: "Browse", intro: "Look around a drive without reading whole files." },
  { name: "Search", intro: "Five ways to find a file: by name, by pattern, by words, by meaning, or both together." },
  { name: "Versions", intro: "See what changed, who changed it, and go back." },
  { name: "Query data", intro: "SQL over the data files in a drive." },
  { name: "Comment", intro: "Threads on a file, a line range or an exact quote." },
  { name: "Share", intro: "Links for people and programs without an account." },
  { name: "Large uploads", intro: "Files up to 5 GiB, straight to S3 storage. Not available on local disk." },
  { name: "Webhooks", intro: "Signed HTTP calls when something changes. They need drive or org `admin`." },
  { name: "Favorites and members", intro: "Personal stars, and who is on the drive." },
  { name: "Maintenance", intro: "Repair the search index." },
] as const

const OPS: Record<string, OpInfo> = {
  write: {
    group: "Read and write",
    summary: "Create a file, or save a new version of one.",
    cli: "write <path> [--content <text> | --file <path>] [-m <message>] [--expected-version <n>]",
    example: {
      cli: `write /launch/announcement.md --file announcement.md -m "First draft"`,
      args: { path: "/launch/announcement.md", content: "# Announcing the Team plan\n", message: "First draft" },
    },
    keywords: "save create upload put overwrite conflict stdin",
  },
  cat: {
    group: "Read and write",
    summary: "Read a text file, or a range of its lines.",
    cli: "cat <path...> [--offset <n>] [--limit <n>] [--raw]",
    example: { cli: "cat /launch/announcement.md --limit 50", args: { path: "/launch/announcement.md", limit: 50 } },
    keywords: "read open view content get download",
    description:
      "Without `limit`, MCP and HTTP return the first 200 lines. If `truncated` is true, read on with `offset`. For every byte of a file, use `agent-fs download` in the CLI, or [raw file bytes](./api-reference.md#raw-file-bytes) over HTTP. Returns { content, totalLines, truncated }.",
  },
  edit: {
    group: "Read and write",
    summary: "Replace one exact string in a file.",
    cli: "edit <path> --old <text> --new <text> [-m <message>]",
    example: {
      cli: `edit /launch/announcement.md --old "Storage is unlimited." --new "50 GB of storage is included."`,
      args: { path: "/launch/announcement.md", old_string: "Storage is unlimited.", new_string: "50 GB of storage is included." },
    },
    keywords: "replace change modify patch update",
  },
  append: {
    group: "Read and write",
    summary: "Add text to the end of a file.",
    cli: "append <path> [--content <text>] [-m <message>]",
    example: { cli: `append /research/log.md --content "Checked the pricing page."`, args: { path: "/research/log.md", content: "Checked the pricing page.\n" } },
    keywords: "add log end",
  },
  tail: {
    group: "Read and write",
    summary: "Read the last lines of a file.",
    cli: "tail <path> [-n <lines>]",
    example: { cli: "tail /research/log.md -n 5", args: { path: "/research/log.md", lines: 5 } },
    keywords: "end last lines",
  },
  cp: {
    group: "Read and write",
    summary: "Copy a file.",
    cli: "cp <from> <to>",
    example: { args: { from: "/launch/announcement.md", to: "/launch/announcement-es.md" } },
    keywords: "duplicate copy",
  },
  mv: {
    group: "Read and write",
    summary: "Move or rename a file. Its history stays at the old path.",
    description: "Copies the current content to the new path, which starts at version 1, and deletes the old path. The old versions and the comments stay at the old path. Stars move with the file. Returns { from, to, version }.",
    cli: "mv <from> <to> [-m <message>]",
    example: { args: { from: "/launch/announcement.md", to: "/launch/team-plan.md" } },
    keywords: "rename move",
  },
  rm: {
    group: "Read and write",
    summary: "Delete a file.",
    cli: "rm <path>",
    example: { args: { path: "/launch/announcement-es.md" } },
    keywords: "delete remove",
  },
  ls: {
    group: "Browse",
    summary: "List one folder.",
    cli: "ls [path...]",
    example: { cli: "ls /research", args: { path: "/research" } },
    keywords: "list directory folder",
  },
  tree: {
    group: "Browse",
    summary: "List files and folders below a path.",
    cli: "tree [path] [--depth <n>]",
    example: { cli: "tree / --depth 2", args: { path: "/", depth: 2 } },
    keywords: "recursive list directory",
  },
  stat: {
    group: "Browse",
    summary: "Size, type, author, version and dates of a file.",
    cli: "stat <path...>",
    example: { args: { path: "/launch/announcement.md" } },
    keywords: "metadata info size hash etag",
  },
  reveal: {
    group: "Browse",
    summary: "The listing of every parent folder of a file, plus its stat.",
    cli: "reveal <path>",
    example: { args: { path: "/launch/announcement.md" } },
    keywords: "ancestors tree view",
  },
  recent: {
    group: "Browse",
    summary: "The latest changes in the drive.",
    cli: "recent [path] [--since <duration>] [--limit <n>]",
    example: { cli: "recent /launch --since 24h", args: { path: "/launch", since: "2026-12-25T00:00:00Z" } },
    keywords: "activity feed changes latest",
  },
  search: {
    group: "Search",
    summary: "Find files by words and by meaning, in one ranked list.",
    cli: "search <query> [--limit <n>]",
    example: { cli: `search "how much storage is included"`, args: { query: "how much storage is included" } },
    keywords: "hybrid semantic natural language question",
  },
  fts: {
    group: "Search",
    summary: "Find words in file content.",
    cli: "fts <pattern> [--path <prefix>]",
    example: { cli: `fts "storage AND team"`, args: { pattern: "storage AND team" } },
    keywords: "full text keyword fulltext",
  },
  "vec-search": {
    group: "Search",
    summary: "Find files by meaning only. Needs an embedding provider.",
    cli: "vec-search <query> [--limit <n>]",
    example: { cli: `vec-search "what does the plan cost"`, args: { query: "what does the plan cost" } },
    keywords: "semantic vector embeddings similarity",
  },
  grep: {
    group: "Search",
    summary: "Find lines that match a regular expression.",
    cli: "grep <pattern> <path>",
    example: { cli: `grep '\\$[0-9]+' /research`, args: { pattern: "\\$[0-9]+", path: "/research" } },
    keywords: "regex regexp lines",
  },
  find: {
    group: "Search",
    summary: "Find a file by an approximate name.",
    cli: "find <query> [--path <prefix>] [--limit <n>]",
    example: { cli: "find annouce", args: { query: "annouce" } },
    keywords: "fuzzy filename typo",
  },
  glob: {
    group: "Search",
    summary: "List files that match a path pattern.",
    cli: "glob <pattern> [--path <prefix>]",
    example: { cli: `glob "**/*.md"`, args: { pattern: "**/*.md" } },
    keywords: "wildcard pattern extension",
  },
  log: {
    group: "Versions",
    summary: "The version history of a file.",
    cli: "log <path> [--limit <n>]",
    example: { args: { path: "/launch/announcement.md" } },
    keywords: "history versions author message",
  },
  diff: {
    group: "Versions",
    summary: "What changed between two versions.",
    cli: "diff <path> --v1 <n> --v2 <n>",
    example: { cli: "diff /launch/announcement.md --v1 1 --v2 4", args: { path: "/launch/announcement.md", v1: 1, v2: 4 } },
    keywords: "compare changes",
  },
  revert: {
    group: "Versions",
    summary: "Go back to an earlier version. This makes a new version.",
    cli: "revert <path> --to <n>",
    example: { cli: "revert /launch/announcement.md --to 1", args: { path: "/launch/announcement.md", version: 1 } },
    keywords: "undo rollback restore",
  },
  sql: {
    group: "Query data",
    summary: "Run DuckDB SQL over CSV, Parquet, Excel, JSON and SQLite files.",
    cli: "sql [query] [-t <name=path>] [--max-rows <n>]",
    example: {
      cli: `sql "SELECT plan, price_usd FROM '/research/pricing.csv' WHERE included_gb > 10"`,
      args: { query: "SELECT plan, price_usd FROM '/research/pricing.csv' WHERE included_gb > 10" },
    },
    keywords: "duckdb csv parquet excel xlsx json sqlite table query",
  },
  "comment-add": {
    group: "Comment",
    summary: "Comment on a file, a line range or a quote, or reply to a comment.",
    cli: "comment add <path> --body <text> [--line-start <n>] [--line-end <n>] [--quote <text>] [--mention <email>]",
    example: {
      cli: `comment add /launch/announcement.md --line-start 5 --line-end 7 --body "The notes say 50 GB, not unlimited."`,
      args: { path: "/launch/announcement.md", lineStart: 5, lineEnd: 7, body: "The notes say 50 GB, not unlimited." },
    },
    keywords: "annotate review reply thread mention feedback",
  },
  "comment-list": {
    group: "Comment",
    summary: "The comments of a file or folder, with their replies.",
    description: "Without a filter, it returns the open threads. `resolved: true` adds the resolved ones to them. Filter by path, by pathPrefix, or by parentId for the replies of one comment. Returns { comments } with the replies inside each comment.",
    cli: "comment list [path] [--prefix <path>] [--resolved] [--limit <n>] [--offset <n>]",
    example: { cli: "comment list /launch/announcement.md", args: { path: "/launch/announcement.md" } },
  },
  "comment-get": { group: "Comment", summary: "One comment with all its replies.", cli: "comment get <id>", example: { args: { id: "<comment-id>" } } },
  "comment-update": {
    group: "Comment",
    summary: "Change the text of your own comment.",
    cli: "comment update <id> --body <text> [--mention <email>] [--clear-mentions]",
    example: { cli: `comment update <comment-id> --body "Now it says 50 GB."`, args: { id: "<comment-id>", body: "Now it says 50 GB." } },
  },
  "comment-delete": { group: "Comment", summary: "Delete your own comment.", cli: "comment delete <id>", example: { args: { id: "<comment-id>" } } },
  "comment-resolve": {
    group: "Comment",
    summary: "Resolve a thread, or open it again.",
    cli: "comment resolve <id>",
    example: { args: { id: "<comment-id>", resolved: true } },
    keywords: "reopen close done",
  },
  "comment-notification-list": {
    group: "Comment",
    summary: "Notifications for you: comments by default, mentions with `kinds`.",
    cli: "comment notifications [--unread] [--kind <comment|mention>] [--limit <n>]",
    example: { cli: "comment notifications --unread --kind mention", args: { unreadOnly: true, kinds: ["mention"] } },
    keywords: "inbox unread mentions",
  },
  "comment-notification-read": {
    group: "Comment",
    summary: "Mark notifications as read.",
    cli: "comment read [ids...] [--all] [--kind <comment|mention>]",
    example: { cli: "comment read --all", args: { all: true } },
  },
  "share-create": {
    group: "Share",
    summary: "Make a public link to a file, or a small website from a folder.",
    cli: "share-create <path> [--expires-in <seconds|never>] [--max-views <n>] [--one-off] [--generate-password]",
    example: { cli: "share-create /launch/announcement.md --one-off", args: { path: "/launch/announcement.md", maxViews: 1 } },
    description:
      "A file gets a page at `/share/<token>` on the API host, with a preview and a Download button. A folder becomes a website at `/site/<token>/`: see [Share links and sites](./sharing.md). The link works for 24 hours by default, and for 7 days at most. With `expiresIn` `null`, it has no time limit. It ends with `share-revoke`, at `maxViews`, or when its creator is removed from the drive or the org. Folders take no `maxViews` and no password. Returns { id, kind, url, urlSource, sharePath, path, expiresIn, expiresAt, maxViews, protected, password? }. The server shows the link only once, so keep the `id` to revoke it.",
    keywords: "public link password one-off site publish html",
  },
  "share-list": {
    group: "Share",
    summary: "The share links of a drive, without the links themselves.",
    cli: "share-list [path] [--mine] [--include-inactive]",
    example: { cli: "share-list --mine", args: { scope: "mine" } },
  },
  "share-revoke": {
    group: "Share",
    summary: "Turn off share links now.",
    cli: "share-revoke [id] [--token <url>] [--path <path>]",
    example: { cli: "share-revoke --path /launch/announcement.md", args: { path: "/launch/announcement.md" } },
    keywords: "disable unshare",
  },
  "signed-url": {
    group: "Share",
    summary: "A temporary direct download URL.",
    cli: "signed-url <path> [--expires-in <seconds>] [--inline]",
    example: { cli: "signed-url /launch/hero.png --expires-in 3600", args: { path: "/launch/hero.png", expiresIn: 3600 } },
    keywords: "presigned presign temporary download s3",
    description:
      "On S3 storage: a presigned URL that downloads the file without a key, for 24 hours by default. Temporary storage credentials can end it sooner. `disposition: \"inline\"` lets the browser show the file. On local disk: a link to the file in the web app (`kind: \"app\"`), which needs a sign-in and does not expire (`expiresIn` is 0), or `UNSUPPORTED_OPERATION` if the server has no web app address. Returns { url, path, expiresIn, expiresAt, kind }.",
  },
  "upload-start": {
    group: "Large uploads",
    summary: "Start an upload in parts.",
    cli: null,
    example: { cli: "write /videos/demo.mp4 --file ./demo.mp4", args: { path: "/videos/demo.mp4", size: 734003200 } },
    keywords: "multipart big file video 413",
  },
  "upload-part-url": {
    group: "Large uploads",
    summary: "A URL to PUT one part to.",
    cli: null,
    example: { args: { path: "/videos/demo.mp4", uploadId: "<upload-id>", partNumber: 1 } },
  },
  "upload-finish": {
    group: "Large uploads",
    summary: "Join the parts and save the file as a new version.",
    cli: null,
    example: { args: { path: "/videos/demo.mp4", uploadId: "<upload-id>", size: 734003200 } },
  },
  "upload-abort": {
    group: "Large uploads",
    summary: "Discard an unfinished upload.",
    cli: null,
    example: { args: { path: "/videos/demo.mp4", uploadId: "<upload-id>" } },
  },
  "webhook-create": {
    group: "Webhooks",
    summary: "Send signed events to a URL.",
    cli: "webhook create <url> --event <type> [--org-wide] [--description <text>] [--path-prefix <folder>]",
    example: {
      cli: "webhook create https://hooks.example.com/agent-fs --event file.changed --path-prefix /launch/",
      args: { url: "https://hooks.example.com/agent-fs", eventTypes: ["file.changed"], pathPrefix: "/launch/" },
    },
    keywords: "callback notify event subscribe",
  },
  "webhook-list": { group: "Webhooks", summary: "The webhooks you can manage.", cli: "webhook list [--scope <drive|org|all>]", example: { args: {} } },
  "webhook-update": {
    group: "Webhooks",
    summary: "Change a webhook, turn it on or off, or replace its secret.",
    cli: "webhook update <id> [--url <url>] [--event <type>] [--enable] [--disable] [--rotate-secret]",
    example: { cli: "webhook update <webhook-id> --rotate-secret", args: { id: "<webhook-id>", rotateSecret: true } },
    keywords: "disable enable rotate secret",
  },
  "webhook-delete": { group: "Webhooks", summary: "Delete a webhook and its delivery history.", cli: "webhook delete <id>", example: { args: { id: "<webhook-id>" } } },
  "webhook-test": { group: "Webhooks", summary: "Send a signed test event now.", cli: "webhook test <id>", example: { args: { id: "<webhook-id>" } }, keywords: "ping" },
  "webhook-deliveries": {
    group: "Webhooks",
    summary: "The delivery log of a webhook, newest first.",
    cli: "webhook deliveries <id> [--status <pending|delivered|failed>] [--limit <n>] [--payload]",
    example: { cli: "webhook deliveries <webhook-id> --status failed", args: { id: "<webhook-id>", status: "failed" } },
    keywords: "failed log retry",
  },
  "webhook-redeliver": {
    group: "Webhooks",
    summary: "Send one delivery again.",
    cli: "webhook redeliver <delivery-id>",
    example: { args: { deliveryId: "<delivery-id>" } },
    keywords: "retry resend",
  },
  "favorite-add": { group: "Favorites and members", summary: "Star a file or folder for yourself.", cli: "favorite-add <path>", example: { args: { path: "/launch" } }, keywords: "star bookmark" },
  "favorite-remove": { group: "Favorites and members", summary: "Remove your star.", cli: "favorite-remove <path>", example: { args: { path: "/launch" } } },
  "favorite-list": { group: "Favorites and members", summary: "Your starred files and folders.", cli: "favorite-list", example: { args: {} } },
  "drive-members": { group: "Favorites and members", summary: "The people and agents on this drive.", cli: "members", example: { args: {} }, keywords: "users who team" },
  reindex: {
    group: "Maintenance",
    summary: "Index files again that failed or were missed.",
    cli: "reindex [--path <path>]",
    example: { cli: "reindex --path /research", args: { path: "/research" } },
    keywords: "embedding repair missing search results",
  },
}

export type Operation = {
  name: string
  group: string
  summary: string
  description: string
  cli: string | null
  keywords: string
  params: { name: string; type: string; required: boolean; notes: string }[]
  example: { cli: string | null; args: Record<string, unknown> }
}

function typeOf(schema: JsonSchema): string {
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ")
  if (schema.const !== undefined) return JSON.stringify(schema.const)
  if (schema.anyOf) return [...new Set(schema.anyOf.map(typeOf))].join(" | ")
  if (schema.type === "array") {
    const inner = typeOf(schema.items ?? {})
    return inner.includes(" ") ? `(${inner})[]` : `${inner}[]`
  }
  return Array.isArray(schema.type) ? schema.type.join(" | ") : (schema.type ?? "object")
}

function notesOf(schema: JsonSchema) {
  const notes: string[] = []
  if (schema.description) notes.push(noDashes(schema.description).replace(/([^.!?])$/, "$1."))
  if (schema.type === "integer" || schema.type === "number") {
    if (schema.minimum !== undefined && schema.maximum !== undefined) notes.push(`${schema.minimum} to ${schema.maximum}.`)
    else if (schema.maximum !== undefined) notes.push(`At most ${schema.maximum}.`)
  }
  if (schema.maxLength !== undefined) notes.push(`At most ${schema.maxLength} characters.`)
  if (schema.default !== undefined) notes.push(`Default: \`${JSON.stringify(schema.default)}\`.`)
  return notes.join(" ")
}

/** The spec text uses long dashes. These docs do not. */
function noDashes(text: string) {
  return text.replace(/\s+[—–]\s+(\w)/g, (_, letter: string) => `. ${letter.toUpperCase()}`)
}

export function readOperations(spec: OpenApiSpec): Operation[] {
  const schemas = spec.paths["/orgs/{orgId}/ops"]?.post?.requestBody?.content["application/json"].schema.oneOf ?? []
  const known = new Map(schemas.map((schema) => [schema.title, schema]))
  const order = [...Object.keys(OPS).filter((name) => known.has(name)), ...[...known.keys()].filter((name) => !OPS[name])]
  return order.map((name) => {
    const schema = known.get(name)!
    // A new op shows up here before someone writes its entry above.
    const info: OpInfo = OPS[name] ?? { group: "Maintenance", summary: noDashes(schema.description ?? "").split(/(?<=\.)\s/)[0], cli: null }
    const required = new Set(schema.required)
    const params = Object.entries(schema.properties ?? {})
      .filter(([param]) => param !== "op" && param !== "driveId")
      .map(([param, value]) => ({ name: param, type: typeOf(value), required: required.has(param), notes: notesOf(value) }))
    const args = info.example?.args ?? {}
    const cliExample = info.example?.cli ?? (info.cli ? defaultCli(info.cli, args) : null)
    return {
      name,
      group: info.group,
      summary: info.summary,
      description: info.description ?? noDashes(schema.description ?? ""),
      cli: info.cli,
      keywords: info.keywords ?? "",
      params,
      example: { cli: cliExample, args },
    }
  })
}

/** `cp <from> <to>` with its example values in place. */
function defaultCli(usage: string, args: Record<string, unknown>) {
  let line = usage.replace(/\s*\[[^\]]*\]/g, "")
  for (const match of line.matchAll(/<([a-z-]+)(?:\.\.\.)?>/g)) {
    const key = match[1].replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
    if (typeof args[key] === "string") line = line.replace(match[0], args[key])
  }
  return line
}

export function missingOperationInfo(spec: OpenApiSpec) {
  return readOperations(spec)
    .map((op) => op.name)
    .filter((name) => !OPS[name])
}

function cell(value: string) {
  return value.replace(/\|/g, "\\|").replace(/\n/g, " ")
}

/** The spec has plain text with `code` in it. Outside the code, a star or an angle bracket is not Markdown. */
function literal(value: string) {
  return value.replace(/`[^`]*`|[*<]/g, (found) => (found.length > 1 ? found : `\\${found}`))
}

export function operationsMarkdown(spec: OpenApiSpec) {
  const operations = readOperations(spec)
  const out: string[] = [
    "# Operations",
    "",
    `agent-fs has ${operations.length} operations. The CLI, the MCP tools and the HTTP API run the same ones, so what you learn in one place works in the others.`,
    "",
    "- **CLI**: `agent-fs <command>`. Add `--json` for output that a program can read.",
    "- **MCP**: the tool has the name of the operation.",
    "- **HTTP**: `POST /orgs/{orgId}/ops` with the name in `op`. Add `driveId` for a drive that is not your default.",
    "",
    "The HTTP examples use three variables: `AGENT_FS_API_URL`, `AGENT_FS_API_KEY` and `ORG_ID`. [`GET /auth/me`](./api-reference.md#get-auth-me) returns your org and drive ids.",
    "",
  ]
  for (const group of GROUPS) {
    const inGroup = operations.filter((op) => op.group === group.name)
    if (inGroup.length === 0) continue
    out.push(`## ${group.name}`, "", group.intro, "")
    for (const op of inGroup) {
      out.push(`### ${op.name}`, "", op.summary, "")
      if (op.cli) out.push("```bash title=\"Usage\"", `agent-fs ${op.cli}`, "```", "")
      if (op.params.length) {
        const notes = op.params.some((param) => param.notes)
        out.push(notes ? "| Parameter | Type | Required | Notes |" : "| Parameter | Type | Required |", notes ? "|---|---|---|---|" : "|---|---|---|")
        for (const param of op.params) {
          const row = `| \`${param.name}\` | \`${cell(param.type)}\` | ${param.required ? "yes" : "no"} |`
          out.push(notes ? `${row} ${cell(literal(param.notes))} |` : row)
        }
        out.push("")
      }
      const args = JSON.stringify(op.example.args, null, 2)
      const body = JSON.stringify({ op: op.name, ...op.example.args }).replace(/'/g, "'\\''")
      if (op.example.cli) out.push('```bash tab="CLI"', `agent-fs ${op.example.cli}`, "```", "")
      out.push('```json tab="MCP"', `{ "name": "${op.name}", "arguments": ${args} }`, "```", "")
      out.push(
        '```bash tab="HTTP"',
        `curl -X POST "$AGENT_FS_API_URL/orgs/$ORG_ID/ops" \\`,
        `  -H "Authorization: Bearer $AGENT_FS_API_KEY" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '${body}'`,
        "```",
        "",
      )
      if (op.description && op.description !== op.summary) out.push(`> [!NOTE]`, `> ${literal(op.description)}`, "")
    }
  }
  return `${out.join("\n").trimEnd()}\n`
}
