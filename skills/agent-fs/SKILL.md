---
name: agent-fs
description: >-
  Use when the user wants to store, retrieve, search, or manage files in agent-fs,
  an agent-first filesystem backed by S3. Triggers on: "save this to agent-fs",
  "find that file", "find a file by name", "store this document", "search agent-fs", "list my files",
  "show version history", "revert file", "set up agent-fs", "get a signed url",
  "upload a large file", "upload a video", "file too large", "413", "presigned upload", "multipart upload",
  "share this file", "share link", "public link", "one-off link", "password-protected link", "share with a password", "revoke a share link", "list my shared links", "manage shared links",
  "publish a site", "host this html", "share a folder", "manage members", "invite user", "invite to a drive", "add to drive", "give access to drive", "invite someone without an account", "accept an invite", "pending invites", "list members", "remove member",
  "update role", "reset api key", "rotate api key", "lost my api key",
  "watch drive changes", "stream file changes", "star this file",
  "add to favorites", "my favorites", "webhook", "notify me when mentioned",
  "webhook deliveries", "redeliver a webhook", "why did my webhook fail",
  "notify on comments", "send comment events to slack", "verify webhook signature",
  "webhook on file change", "notify when a file is written", file
  persistence for agents, shared agent filesystem, or any
  mention of the agent-fs CLI. Also use when the user needs to manage drives,
  manage org/drive members, generate presigned URLs, check recent activity, or use
  semantic search across stored files. Also use when the user wants to run SQL
  over stored data files ("query this csv", "sql over my files", "duckdb",
  "aggregate the parquet file", "query the sqlite db", "join these spreadsheets",
  "query every csv in a folder").
  Also use when the user wants to mount or
  unmount agent-fs as a Linux FUSE filesystem ("mount agent-fs", "fuse mount",
  "fuse", "remote mount", "sandbox mount", "expose drives as files",
  "use cat/grep/mv on my agent-fs files", "umount the drive", "mount a remote
  drive", "mount from sprite", "mount from e2b", "mount from hetzner"), or mount
  a drive in Finder on macOS ("mount on my mac", "agent-fs in Finder", "open in
  agent-fs web", "mount at login"). Also use
  when the user wants to use agent-fs as a just-bash filesystem. Also use when the
  user wants to set up agent-fs without Docker or S3 ("local filesystem backend",
  "filesystem storage", "no docker", "onboard --filesystem", "store files on disk"),
  or to move its database to Postgres ("migrate agent-fs to postgres", "db check", "db copy").
  If the user
  mentions agent-fs in any context, always consult this skill.
---

# agent-fs CLI

agent-fs is an agent-first filesystem with version history, full-text search (FTS5), and semantic search. Its CLI prints JSON with `--json`, so agents can parse the output. Files are organized in drives within orgs.

## Storage Backends

agent-fs stores file bytes in a pluggable storage backend. The durable value (version history, comments, and search) lives in the server's database and works identically on every backend. That database is a SQLite file, or Postgres when the server has `AGENT_FS_DATABASE_URL` set. Commands are the same on both, but search can differ slightly. `agent-fs db check` tests a Postgres database for the move, and `agent-fs db copy` copies the SQLite database into it ([guide](https://agent-fs.dev/docs/postgres), [differences and backup](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#postgres-instead-of-sqlite)).

| Backend | Setup | Versioning tier | `signed-url` |
|---------|-------|-----------------|--------------|
| **S3 storage** (default: MinIO) | `agent-fs onboard -y` (local MinIO, needs Docker) or `--s3-*` flags for any S3-compatible store (AWS, R2, Tigris, etc.) | Full while bucket versioning is on (`revert` + historical `diff` via S3 object versioning), else basic. `onboard` leaves it off | Real signed URL (public, time-limited) |
| **Local disk** | `agent-fs onboard --filesystem` (no Docker, no S3) | Full: `revert` + historical `diff` via content-addressed blobs on disk | With `AGENT_FS_APP_URL` set on the server: an authenticated in-app link (requires sign-in; does not expire). Without it: `UNSUPPORTED_OPERATION` |

Local disk is always **full-tier**: `revert` and historical `diff` always work. S3 storage is full-tier only while its bucket has versioning on. To turn it on, start the server with `S3_ENABLE_VERSIONING=true`, or use your provider's setting and restart the server. Only versions saved after that can come back. Without it, S3 storage is **basic-tier**: `revert` fails cleanly with `UNSUPPORTED_OPERATION` (HTTP 422), and `diff` does not compare content. Current content, listing, comments, and search keep working. To check a server, compare two recently saved versions with `agent-fs diff --json`: `source: "content"` means that it keeps old content.

## Quick Start

Run `onboard` only on a machine that does not use agent-fs yet. It replaces the storage settings of an existing install, and can delete saved keys.

```bash
# 1. Set up (local MinIO, requires Docker)
agent-fs onboard -y

# Or with no Docker and no S3: files on local disk, in ~/.agent-fs/storage
agent-fs onboard --filesystem

# Or on local disk in another folder
agent-fs onboard --filesystem --storage-root /data/agent-fs

# 2. Start the server. Every command below talks to it
#    With MinIO, start it once with S3_ENABLE_VERSIONING=true, so that revert and diff work
#    EMBEDDING_PROVIDER=local keeps file texts here, also when OPENAI_API_KEY or GEMINI_API_KEY is set
#    If the server uses OpenAI or another provider, leave it out
EMBEDDING_PROVIDER=local agent-fs daemon start

# 3. Start using it
echo "hello world" | agent-fs write docs/readme.txt -m "initial version"
agent-fs cat docs/readme.txt
```

For custom S3 (AWS, R2, etc.), use flags: `agent-fs onboard --s3-endpoint <url> --s3-bucket <name> --s3-access-key <key> --s3-secret-key <key>`.

On AWS with an IAM role (EKS Pod Identity, IRSA, ECS, EC2) or an SSO profile, leave out both key flags: `agent-fs onboard --s3-endpoint <url> --s3-bucket <name> --s3-region <region>`. agent-fs then uses the AWS SDK's default credential chain. `AWS_ACCESS_KEY_ID` with `AWS_SESSION_TOKEN` goes to that chain too, over any saved or `S3_*` keys; the chain reads those variables first unless `AWS_PROFILE` is set. Otherwise a key pair wins: saved keys (`agent-fs onboard --local` saves MinIO's), `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY`, or `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`. To drop it, run `agent-fs config set s3.accessKeyId ""` and `agent-fs config set s3.secretAccessKey ""`, unset those variables, and restart the server (`agent-fs daemon stop`, then `EMBEDDING_PROVIDER=local agent-fs daemon start`, without the variable if the server uses OpenAI or another provider), which reads both at start. Signed URLs then live at most until the temporary credentials expire. `expiresAt` says when, unless the credentials carry no expiry: `AWS_*` keys without `AWS_CREDENTIAL_EXPIRATION`, session keys saved in a profile, `credential_process` output without `Expiration`.

Local disk (`--filesystem`, equivalently `--storage local`) needs no Docker and no S3. Bytes are stored under `--storage-root` (default `~/.agent-fs/storage`). Every version is content-addressed, so `revert` and historical `diff` always work.

## just-bash Adapter

Use `@desplega.ai/agent-fs-just-bash` when a `just-bash` environment needs to
read and write through agent-fs as its `fs` implementation.

```ts
import { Bash } from "just-bash";
import { AgentFsFileSystem } from "@desplega.ai/agent-fs-just-bash";

const fs = new AgentFsFileSystem({
  baseUrl: process.env.AGENT_FS_API_URL,
  apiKey: process.env.AGENT_FS_API_KEY,
  orgId: "<org-id>",
  driveId: "<drive-id>",
});

const bash = new Bash({ fs, cwd: "/" });
```

The adapter uses `/raw` for byte-safe reads/writes and `/ops` for listing and
metadata. Empty directories are represented by a hidden `.agent-fs-dir` marker;
symlinks are unsupported and throw `EPERM`.

## Essential Patterns

1. **Use JSON for machine output.** Pass `--json` when parsing CLI output. `download` without a local path still writes raw bytes to stdout. Some commands print plain text even with `--json`, such as `daemon status`, `auth register`, `config set`, `org switch`, `drive switch` and `member update-role`. Errors are plain text on stderr.

2. **A server must be running.** The CLI is an HTTP client. Start a local server with `EMBEDDING_PROVIDER=local agent-fs daemon start` (`onboard` does not start it). If your server uses OpenAI or another provider, leave out `EMBEDDING_PROVIDER=local`. For a remote server, run `agent-fs config set apiUrl <url>` and `agent-fs config set apiKey <key>`, or set `AGENT_FS_API_URL` and `AGENT_FS_API_KEY`. Without one, commands fail with `Cannot connect to agent-fs daemon`. `auth register` and `auth whoami` also work against the local database when the server is down.

3. **Default org/drive resolution.** The CLI takes the first that is set: `--org`/`--drive`, then local config (`org switch <id>` / `drive switch <id>`, sticky per machine), then `AGENT_FS_DEFAULT_ORG_ID`. That variable is a deployment-level hint, e.g. the shared org an agent-swarm worker container is provisioned to write to. If only the org is set, the drive is that org's default drive. Last is the account's own default from `GET /auth/me`: the auto-created personal org and its default drive. Do not choose a drive with `AGENT_FS_DEFAULT_DRIVE_ID`. Only some commands read it, such as `download`, `comment`, and `write` with `--file` or a pipe. `ls`, `cat`, `edit`, `search`, `sql` and `write --content` ignore it. Check `agent-fs org current` / `agent-fs drive current` (`source` field) if a write lands somewhere unexpected. `drive current` reads `AGENT_FS_DEFAULT_DRIVE_ID`, so it can name a drive that `ls` and `cat` do not use. `--org` and `--drive` each take an id or an exact name (`agent-fs --org acme --drive notes ls`). A name that two orgs or two drives share is an error that lists the ids. `--drive` without `--org` finds the drive's org: the default org first, then your other orgs.

4. **Stdin and file upload.** `write` accepts raw bytes from stdin or `--file`, and text from `--content`. `append` accepts text via stdin or `--content`:
   ```bash
   # Preferred for multi-line text
   echo "content here" | agent-fs write path/to/file.txt

   # Inline for short content
   agent-fs write path/to/file.txt --content "short text"

   # Binary-safe upload
   agent-fs write assets/screenshot.png --file ./screenshot.png
   ```

5. **Paths**: use forward slashes. A leading slash is optional. agent-fs returns and stores the canonical form, such as `/docs/notes/meeting.md`.

6. **Version messages** are optional but recommended for auditability:
   ```bash
   agent-fs write docs/spec.md --content "..." -m "added API section"
   ```

7. **Optimistic concurrency.** Use `--expected-version` on `write` to prevent conflicts:
   ```bash
   agent-fs write config.json --content '{}' --expected-version 3
   # Fails if file is not at version 3
   agent-fs write config.json --content '{}' --expected-version 0
   # Create only: fails if a file is at the path (a moved or deleted one does not count)
   ```

## Command Quick Reference

### File Operations

`read` is another name for `cat`, and `list` for `ls`. There is no `upload` or `put` command: use `agent-fs write <path> --file <local-path>`. The error codes named here, such as `NOT_FOUND`, are in API and MCP answers. The CLI prints the message without the code, and exits with 1.

| Command | Usage | Description |
|---------|-------|-------------|
| `write` | `agent-fs write <path> [--content <text>] [--file <local-path>] [-m, --message <msg>] [--expected-version <n>]` | Write text or binary bytes. Above 100 MiB the CLI uploads straight to storage in retried parts (up to 5 GiB, S3 storage only) |
| `cat` | `agent-fs cat <path...> [--offset <n>] [--limit <n>] [--raw]` | Read text file content (`VALIDATION_ERROR` for a folder, with an `agent-fs ls` hint; `NOT_FOUND` for a missing path) |
| `edit` | `agent-fs edit <path> --old <text> --new <text> [-m, --message <msg>]` | Replace one text in a file. `--old` must be in it exactly once |
| `append` | `agent-fs append <path> [--content <text>] [-m, --message <msg>]` | Append to file (stdin or --content) |
| `tail` | `agent-fs tail <path> [--lines <n>]` | Last N lines (default: 20). Same folder and missing-path errors as `cat` |
| `ls` | `agent-fs ls [path...]` | List immediate directory contents (defaults to /) |
| `stat` | `agent-fs stat <path...>` | Show file metadata: size, version, timestamps, and embedding status (`pending`, `indexed`, `failed`, or `skipped`). `--json` adds `etag` and `contentHash`. Compare `etag` for equality to tell whether content changed. `contentHash` is the SHA-256 of the current bytes, absent when unknown |
| `reveal` | `agent-fs reveal <path>` | Everything needed to show one file in a tree, in one call. Returns the `ls` listing of every ancestor (root first, as `listings: [{ path, entries }]`) plus the file's `stat`. Same permissions as `ls`; `NOT_FOUND` for a missing file, `VALIDATION_ERROR` for a path over 4096 characters or 128 levels deep. Prefer `ls`/`stat` for ordinary reads. |
| `tree` | `agent-fs tree [path] [--depth <n>]` | Recursive directory listing. With `--depth`, folders at the limit show without their contents |
| `glob` | `agent-fs glob <pattern> [--path <prefix>]` | Find files by pattern (`*.md`, `**/*.md`) across all storage pages. Case-sensitive |
| `find` | `agent-fs find <query> [--path <prefix>] [--limit <n>]` | Find files by approximate name. Ignores case and accents and takes words in any order (query up to 256 characters). When no file has every word as typed, letters can be skipped (`zphr` finds `Zephyr.pdf`). Best match first: file-name hits rank above folder hits. Default limit 50. Returns `{ matches, total }` |
| `rm` | `agent-fs rm <path>` | Delete one file, not a folder (`NOT_FOUND` if no live file is at the path) |
| `mv` | `agent-fs mv <from> <to> [-m, --message <msg>]` | Move or rename one file, not a folder (`NOT_FOUND` if the source is missing). `<to>` is a file path: `/` is refused with `VALIDATION_ERROR` |
| `cp` | `agent-fs cp <from> <to>` | Copy one file, not a folder (`NOT_FOUND` if the source is missing). `<to>` is a file path: `/` is refused with `VALIDATION_ERROR` |
| `signed-url` | `agent-fs signed-url <path> [--expires-in <seconds>] [--inline]` | Generate a download URL. On S3 storage: a signed URL (default 24h, max 7 days, `kind: "presigned"`). On local disk: an authenticated in-app link (`kind: "app"`, requires sign-in, non-expiring) when the server has `AGENT_FS_APP_URL`, else `UNSUPPORTED_OPERATION`. By default the URL forces a download; `--inline` makes the browser render the file instead (PDF, image). |
| `share-create` | `agent-fs share-create <path> [--expires-in <seconds\|never>] [--max-views <n>] [--one-off] [--generate-password \| --password-stdin \| --password <pw>]` | Create a public link for a file or folder. A file gets a `/share/<token>` page on the API host, with a read-only preview and a Download button. The preview covers markdown, text/code, image, PDF, audio, video, and HTML rendered in a sandbox. A folder becomes an HTML site at `/site/<token>/` (`kind: "site"`, no view limits). Default 24h, max 7 days. `--expires-in never` (API: `expiresIn: null`) makes a link with no time limit (a revoke or a view limit still ends it). `--one-off` (= `--max-views 1`) makes a file link single-use. `--generate-password` (API: `generatePassword: true`) or `--password-stdin`/`--password` (API: `password`, 8-256 chars) makes a file link ask for a password; a generated one is returned once as `password`. Folders reject a password. Returns `{ id, kind, url, urlSource, sharePath, path, expiresIn, expiresAt, maxViews, protected, password? }` (both expiry fields `null` for a link that never expires); `urlSource` is `configured` when `url` is built on `AGENT_FS_PUBLIC_URL`. |
| `share-revoke` | `agent-fs share-revoke [<id>] [--token <token-or-url>] [--path <path>]` | Kill share links immediately. Exactly one selector: the `id` from `share-create`, the token/URL, or a file or folder path (every link to it). Only for the creator, a drive admin, or an org admin on the drive. |
| `share-list` | `agent-fs share-list [<path>] [--mine] [--include-inactive] [--limit <n>] [--offset <n>]` | List share links. Each has `id`, `drive`, `path`, `kind`, `status` (`active`, `expired`, `exhausted`, `revoked`), creator, `expiresAt` (`null` = never), `views`/`maxViews` and `canRevoke`. `protected` means that it has a password (CLI column `PW`). `revokedAt`/`revokedBy` say when and by whom it was revoked. `revokedBy` is `null` for links revoked before that was recorded, or ended by their creator's removal from the drive or org. Default: active links in the current drive. Drive admins and org admins see every member's links, others only their own (`visibility`). With a path: that file or folder's links plus folder links that also publish it (`relation: "covering"`). The path is at most 1,024 bytes. `--mine`: your links in every drive of the current org. Never returns the URL or token (a link is shown only once, by `share-create`); revoke a row with `share-revoke <id>` on its drive. |
| `download` | `agent-fs download <path> [<local-path>]` | Download raw bytes: to stdout, or to `<local-path>` (also accepted as `-o, --output <local-path>`). A local path that is an existing directory gets the file under its own name |
| `download --to` | `agent-fs download <path...> --to <dir>` | Write every given file into one local directory, created when needed |
| `watch` | `agent-fs watch [--json]` | Stream active-drive changes until Ctrl+C. Bearer endpoint: `GET /orgs/:orgId/drives/:driveId/events` emits `ready`, `file.changed`, and `comment.changed`. |

`cat` is a paginated viewer, not a raw file reader. Without `--limit`, it defaults to the first 200 lines at a TTY, but returns the **whole file** when stdout is piped or redirected. When the file goes on after the last line returned, a `truncated: showing N of M lines (use --limit)` note goes to **stderr**, never to stdout. The default (non-`--raw`, TTY) view also prefixes each line with a line number for readability; that prefix is **not** part of the stored bytes. For a complete, byte-exact read, use `agent-fs download <path> -o <file>`. You need one before parsing as CSV/JSON, or any time a partial read would corrupt the data. `agent-fs cat <path> --raw` is not the same: at a TTY it also stops at 200 lines, and it drops a byte order mark.

**Several files: one command, not a loop.** `cat`, `ls`, `stat` and `download --to` take many paths in one process, which is several times faster than one command per file:

```bash
agent-fs cat docs/a.md docs/b.md docs/c.md
agent-fs stat docs/a.md docs/b.md --json
agent-fs download docs/a.md docs/b.md --to ./docs
```

With two or more paths, each result follows a `==> <path> <==` line and ends its last line. `--json` prints one array with a row for each path, in your order (`download --to` also for one path). A path that fails goes to stderr and gets an `error` field in the array, the others still print, and the exit code is 1. For exact bytes use `download`.

### Versioning

| Command | Usage | Description |
|---------|-------|-------------|
| `log` | `agent-fs log <path> [--limit <n>]` | Show version history (`NOT_FOUND` if the path never had a version; a deleted file keeps its history) |
| `diff` | `agent-fs diff <path> --v1 <n> --v2 <n>` | Diff between versions |
| `revert` | `agent-fs revert <path> --to <n>` | Revert to a previous version (the API and MCP parameter is `version`) |

`log` works on every backend (version metadata is in the database). `revert` and historical `diff` (comparing two stored versions) need a **full-tier** backend: local disk, or S3 storage with bucket versioning on. On a basic-tier backend without object versioning, `revert` fails cleanly with `UNSUPPORTED_OPERATION` (HTTP 422), and `diff` degrades instead of comparing content.

Every `diff` result carries `source`. It is `content` (both versions compared), `summary` (not compared; `changes` is the stored edit snippet), or `none` (not compared and no summary; `write` stores none). **Only `source: "content"` with empty `changes` means the versions are identical.** The CLI prints a "versions were not compared" warning on stderr for the other two. To verify an in-place edit when `source` is not `content`, `cat` the current file and check the edited text directly.

**Broken-link warnings on markdown writes.** When `write` stores a `.md`/`.mdx` file, it checks the link and image targets (the first 50) against the same drive. Relative targets resolve from the file's own folder, like GitHub and the web app: in `/reports/a.md`, `img/x.png` means `/reports/img/x.png`, and `/img/x.png` means the drive root. External URLs (`https:`, `mailto:`, `data:`) and `#anchor` links are skipped. Missing targets come back as `warnings: [{ link, resolvedPath, message }]`, a field that is only present when something is missing; the CLI prints them on stderr. The write still succeeds. A warning only means "not found at write time", so upload the images first, or ignore warnings for files you upload next.

### Search & Discovery

| Command | Usage | Description |
|---------|-------|-------------|
| `grep` | `agent-fs grep <pattern> <path>` | Regex search in the indexed content of one file or a folder (the extracted text for PDF and HTML) |
| `fts` | `agent-fs fts <pattern> [--path <prefix>]` | Full-text search with FTS5 query syntax in the active drive. The path prefix is case-sensitive |
| `search` | `agent-fs search <query> [--limit <n>]` | Hybrid search (semantic + keyword, best for general queries) |
| `vec-search` | `agent-fs vec-search <query> [--limit <n>]` | Semantic search over distinct files in the active drive |
| `recent` | `agent-fs recent [path] [--since <duration>] [--limit <n>]` | Recent activity. `--since` accepts `<integer><s\|m\|h\|d\|w>` (`90m`, `24h`, `2w`) or an ISO-8601 date; malformed or out-of-range values fail locally. |
| `reindex` | `agent-fs reindex [--path <path>]` | Re-index files with failed/missing embeddings, in the whole drive, one folder or one file. Skip `indexed` and `skipped` files |

**When to use which:**
- `find`: you know roughly what the file is called (`agent-fs find "zephyr deck"`)
- `grep`: you know the exact pattern and path (regex)
- `fts`: keyword search across all indexed files (fast, FTS5-based)
- `search`: general-purpose search combining keywords and meaning (recommended default)
- `vec-search`: pure semantic search when you want conceptual matches only

Local models reuse recent query embeddings for the same user and drive across `search` and `vec-search`.
The server checks for database changes before it reuses vector matches. It reads current file metadata on each request.
On large drives, the server can use HNSW to select likely matches for `search` and `vec-search`.
It scores those candidates with the original vectors. Approximate selection can miss a nearby file.
The server saves the graph across restarts. Searches can run more slowly during a rebuild.
Set `AGENT_FS_VECTOR_INDEX=exact` on a server with SQLite to require exhaustive vector search. It has no effect on Postgres.

Search uses the active org and drive. Check `org current` and `drive current`, or pass explicit `--org` and `--drive` flags.
`glob`, `ls`, and `tree` read every S3 listing page. A drive with more than 1,000 objects remains searchable.
`ls` reads metadata only for immediate file objects, in bounded queries using exact paths.
Objects without live metadata remain visible with storage size and modification time.
Folder validation limits concurrent storage checks when live metadata is absent.
`tree --depth` lists one level at a time, so it does not read the files below the limit. It reads metadata only for the files it returns.
When that would need more listings than the files below the limit are worth, it reads one flat listing instead.
Local listings skip unrelated directories and stop when their object limit is satisfied.
`recent` uses a drive and timestamp index. Existing databases receive that index and the live-file summary index at startup.
`search` and `vec-search` select semantic candidates within the active drive and count distinct files toward the limit.
PDF text is searchable. In `search` and `vec-search`, semantic hits in PDF text carry `page`.
An HTML file (`.html`) is indexed as the text a reader sees: no tags, styles, scripts or comments. `alt` and `title` text and the text in inline SVG are kept.
`search`, `fts`, `vec-search` and `grep` all match that text, so a pattern for markup finds nothing in an HTML file. To read the source, `cat` it.
A page with `<meta name="robots" content="noindex">` stays out of search and `grep`; remove the tag and write the file again to index it.
A newer server indexes HTML from before version 0.18.49 again, at its first start with an embedding model. Without one, run `agent-fs reindex`.
An HTML file over the server's upload size limit (`AGENT_FS_MAX_UPLOAD_BYTES`) is not indexed, and `reindex` does not read it.
With EmbeddingGemma 2, semantic search also finds PNG, JPEG, WebP, GIF, and the first 3 PDF pages as images.
Results carry `kind: "text"` or `kind: "image"` for semantic matches.
Image matches use `[image]` snippets. PDF page images use `[PDF page N]` snippets and carry `page`.
Text snippets are HTML fragments: file text is HTML-escaped (`&lt;`, `&amp;`) and matches are wrapped in `<b></b>`.
Search still returns one result per file. The best semantic chunk determines `kind` and `page`.
Hybrid search doubles an image's vector contribution only when cosine similarity reaches 0.69 and FTS misses the file.
Lower similarities keep one vector contribution. An FTS match still adds its keyword contribution.
Image indexing runs in the background, so a new image can take time to appear.
Use `agent-fs signed-url <path> --inline` to view the file, or omit `--inline` to download it.
On local disk, the URL requires an authenticated drive member.
Set `AGENT_FS_EMBEDDING_MAX_BYTES` on the server to cap text embeddings by UTF-8 bytes after base64 stripping.
Use a positive integer. Unset or invalid values mean no cap.
Text over the cap keeps full-text search, loses text chunks and vectors, and reports `skipped`.
Text over 2,000,000 characters after base64 stripping also reports `skipped`, even without a byte cap.
The cap measures extracted text for PDFs. PDF text keeps base64 to preserve page offsets. Images and PDF-page embeddings stay unchanged.
Restart after a cap change. At boot, the server queues skipped files and indexed files larger than the new cap.
When a cap is set, it also queues legacy NULL-status files whose FTS text exceeds the cap in bytes.
These checks use original FTS bytes and can queue extra files that contain base64.

Set `AGENT_FS_EMBEDDING_EXCLUDE_DRIVES` to comma-separated drive IDs to exclude their text, image and PDF-page embeddings.
The parser trims IDs and ignores empty entries. Unset or empty values exclude no drives.
Excluded drives keep FTS, lose vectors and report text status `skipped`. Their image status stays NULL.
Restart after changes. The server queues newly excluded text files and deletes their image chunks and vectors.
When a drive leaves the list, the server queues its skipped text and makes its images eligible again.

Semantic results require an embedding model. Without one, `vec-search` finds nothing and `search` matches keywords only. In the CLI, only `--json` shows the `hint` that says so.
For local semantic search, set `EMBEDDING_PROVIDER=local` and `EMBEDDING_MODEL=embeddinggemma-2` to select EmbeddingGemma 2.
With an empty model setting, fresh indexes use EmbeddingGemma 2 when transformers 4.3.1 loads locally. Otherwise, they use nomic.
Existing nomic indexes stay on nomic. Set `EMBEDDING_MODEL=nomic-embed-text-v1.5` to select nomic explicitly.

Without `EMBEDDING_PROVIDER`, an `OPENAI_API_KEY` or `GEMINI_API_KEY` in the environment of the server wins over the config. The server then sends the text of your files to OpenAI or Google. To keep the text on the server, always start it with `EMBEDDING_PROVIDER=local`.

For OpenRouter text embeddings, set `EMBEDDING_PROVIDER=openrouter` and `EMBEDDING_API_KEY` (or `OPENROUTER_API_KEY`) on the server.
`EMBEDDING_MODEL` defaults to `openai/text-embedding-3-small`; other models must support 768 dimensions.
Restart after changing the model or provider. Existing files are re-embedded in the background after warmup, with API usage billed to the configured key. Search may mix old and new vectors until it finishes.

For Cheaper Inference text embeddings, set `EMBEDDING_PROVIDER=cheaperinference` and `EMBEDDING_API_KEY` (or `CHEAPER_INFERENCE_API_KEY`) on the server.
`EMBEDDING_MODEL` defaults to `text-embedding-3-small`; other models must support 768 dimensions. The same restart and re-embedding rules apply.

For TrustedRouter text embeddings, set `EMBEDDING_PROVIDER=trustedrouter` and `EMBEDDING_API_KEY` (or `TRUSTEDROUTER_API_KEY`) on the server.
`EMBEDDING_MODEL` defaults to `openai/text-embedding-3-small`; other models must support 768 dimensions. The same restart and re-embedding rules apply.

`vec-search` scores are cosine similarity. The score scale depends on the model. A good match with nomic scores about 0.6. Ranking matters more than the absolute score. Every query returns its nearest files, so check their relevance before you trust a result. Hybrid `search` scores are ranks, scaled to 0 to 1: 1 means first in every list that can match the file. All three search ops return `tookMs`, the server time for the query. If the embedding model returns an unusable vector, `search` and `vec-search` fail with `EMBEDDING_PROVIDER_ERROR` (HTTP 502). Check the provider configuration, then try again.

`fts` accepts raw FTS5 syntax. Quote punctuation-bearing terms with FTS double quotes inside shell single quotes:

```bash
agent-fs glob '**/*ai-tinkerers*'
agent-fs glob '**/*ai-tinkerers*' --path thoughts/research
agent-fs find 'ai tinkerers'
agent-fs find 'ai tinkerers' --path thoughts/research
agent-fs fts '"ai-tinkerers"'
agent-fs fts 'ai AND tinkerers'
```

On a server with Postgres, `NEAR(a b, n)` ignores the distance `n`, and results can come in a slightly different order.
Double an embedded quote inside an FTS quoted term. Backslash escaping does not escape an FTS quote.
Glob patterns are case-sensitive. Full-text matches indexed tokens. Neither mode corrects spelling errors.
`find` ignores case and accents in the query. It matches skipped letters only when no file has every word as typed. It does not correct swapped or wrong letters.
If you know the folder, use `--path` with its exact case. This limits the database search to that folder and its descendants. For `fts`, end it with `/`: `--path docs` also matches `/docs-old/`.

### SQL Queries (DuckDB)

| Command | Usage | Description |
|---------|-------|-------------|
| `sql` | `agent-fs sql [query] [-t name=path[:format]]... [--max-rows <n>]` | Run DuckDB SQL over stored documents. Reads the query from stdin if omitted |

Supported formats: csv, tsv, parquet, xlsx, json, ndjson/jsonl (each also `.gz` except parquet/xlsx), sqlite (`.db`/`.sqlite`/`.sqlite3`), and `.duckdb`. Reference file-format documents directly by quoted drive path inside the query, or bind any document to a table name with `-t`. A glob in the path (`'/lake/tasks/*.csv'`, `'/lake/**/*.parquet'`; `*`, `?`, `**`) reads every match as one table, columns unified by name. All matches must share one format, no match fails as not found, and a glob is capped at 200 files. Bind it as `{ path, includeFilename: true }` (API/MCP) to add a `filename` column with each row's drive path. SQLite/DuckDB databases require a `-t` binding and expose their tables as `<name>.<table>`. Append `:format` to a binding to query documents with non-standard extensions (e.g. `-t logs=/raw/data.txt:csv`). Queries are sandboxed: no host filesystem or network access. Results cap at `--max-rows` (default 1000, max 10000) and at a server-side result size limit (16 MB by default). `truncated: true` in JSON output signals more rows exist. `--max-rows` is an integer; malformed values fail locally before the request.

Inside the agent swarm, prefer the `data-query` MCP tool (`ctx.data.query` in scripts) over a raw `sql` call. It logs the call and renders the result as cards and sheets.

### Comments

| Command | Usage | Description |
|---------|-------|-------------|
| `comment add` | `agent-fs comment add <path> --body <text> [--mention <user-id-or-email>]... [--line <n> \| --line-start <n> --line-end <n>] [--quote <text> [--quote-prefix <text>] [--quote-suffix <text>]] [--quoted-content <text>]` | Add a comment to a file. `--quote` anchors it to exact text. After edits, the web app finds the text again or marks the anchor as lost. Prefix/suffix pick the right occurrence when the text repeats. Repeat `--mention` to notify drive members; each one also fires a `comment.mentioned` webhook. |
| `comment reply` | `agent-fs comment reply <comment-id> --body <text> [--mention <user-id-or-email>]...` | Reply to a comment and optionally mention drive members |
| `comment list` | `agent-fs comment list [path] [--prefix <path>] [--resolved] [--limit <n>] [--offset <n>]` | List open comments with inline replies. `--resolved` adds the resolved ones. Use `--prefix` for all comments below a directory. Do not combine a positional path with `--prefix`. `--limit` and `--offset` are integers; malformed values fail locally. |
| `comment get` | `agent-fs comment get <id>` | Get a comment with its replies |
| `comment update` | `agent-fs comment update <id> --body <text> [--mention <user-id-or-email>]... [--clear-mentions]` | Update a comment and optionally replace or clear its mentions (author only) |
| `comment delete` | `agent-fs comment delete <id>` | Soft-delete a comment (author only) |
| `comment resolve` | `agent-fs comment resolve <id>` | Resolve a comment |
| `comment reopen` | `agent-fs comment reopen <id>` | Reopen a resolved comment |
| `comment notifications` | `agent-fs comment notifications [--kind <comment\|mention>]... [--unread] [--limit <n>]` | List notifications for the current user. The default kind is `comment`. |
| `comment read` | `agent-fs comment read [ids...] [--all [--kind <comment\|mention>]...]` | Mark selected notification event IDs as read, or with `--all` every active-drive notification of the given kinds. `--all` defaults to `comment`: mentions need `--kind mention`. |

**Only `--mention` (the `mentions` param) creates a `mention` notification and fires the `comment.mentioned` webhook. Typing `@name` in the body text does nothing.** Each new comment also gives every other drive member a `comment` notification. `comment update` with `--mention` fires `comment.mentioned` only for users it newly adds.

Comments work on any file, HTML included. People can select text on a rendered `.html` page in the web app and comment on it, as on a markdown preview. Those comments carry a `quote` and the source lines the text sits on. They have no lines when a script added the text after the page loaded. Use `--quote` on HTML for the same reason: it anchors to the text people see on the page.

### Webhooks

A webhook sends a signed HTTP POST (Standard Webhooks headers) to a URL when a comment changes or a file gets a new version. Event types: `comment.created`, `comment.mentioned`, `comment.updated`, `comment.resolved`, `comment.reopened`, `comment.deleted`, `file.changed`. A hook gets only the types it lists: `file.changed` must be named explicitly. Full receiver guide: `docs/webhooks.md` (https://agent-fs.dev/docs/webhooks).

| Command | Usage | Who may run it | Description |
|---------|-------|----------------|-------------|
| `webhook create` | `agent-fs webhook create <url> --event <type>... [--org-wide] [--description <text>] [--path-prefix <dir>]` | Drive admin or org admin; `--org-wide` needs org admin | Create a hook for the active drive, or with `--org-wide` for every drive in the org. `--path-prefix /docs/` limits `file.changed` to that directory (comment events are not filtered). Prints the `whsec_` signing secret **once**. |
| `webhook list` | `agent-fs webhook list [--scope drive\|org\|all]` | Drive admin (drive hooks), org admin (org hooks) | List hooks with their state (`enabled`, `disabledReason`, `consecutiveFailures`, `workerEnabled`). Never shows secrets. |
| `webhook update` | `agent-fs webhook update <id> [--url <url>] [--event <type>]... [--description <text>] [--path-prefix <dir>] [--enable\|--disable] [--rotate-secret]` | Drive hook: drive admin or org admin. Org hook: org admin | Change a hook. `--event` replaces the list. An empty `--path-prefix` clears it. `--enable` resets the failure state. `--rotate-secret` prints a new secret once; the old one stops working at once. |
| `webhook delete` | `agent-fs webhook delete <id>` | Drive hook: drive admin or org admin. Org hook: org admin | Delete a hook and its deliveries. |
| `webhook test` | `agent-fs webhook test <id>` | Drive hook: drive admin or org admin. Org hook: org admin | Send a signed `ping` now and print `{ ok, statusCode, error, durationMs }`. Exits 1 unless the receiver answers 2xx. Works with the worker off. |
| `webhook deliveries` | `agent-fs webhook deliveries <id> [--status pending\|delivered\|failed] [--limit <n>] [--cursor <cursor>] [--payload]` | Same as the hook | List the hook's deliveries newest first: `status`, `attempts`, `nextAttemptAt`, `lastStatusCode`, `lastError`. `--payload` adds the exact JSON body sent. Page with `nextCursor`. |
| `webhook redeliver` | `agent-fs webhook redeliver <delivery-id>` | Same as the hook | Send one delivery again now with the same `webhook-id` and body. Keeps the attempt count. Refused while the hook is disabled: run `webhook update <id> --enable` first. |

- The URL must be public `https://`. Private, loopback and link-local targets are refused unless the server lists the host in `AGENT_FS_WEBHOOK_ALLOWED_HOSTS`. Redirects are not followed, so give the final URL.
- Except for `webhook test`, nothing is sent unless the server runs with `AGENT_FS_WEBHOOK_WORKER=true`. `workerEnabled: false` in a response means events only queue.
- Delivery is at least once: dedupe on the `webhook-id` header. Failures retry for about 28 hours. A `410` answer, or 5 days of failures, disables the hook.
- Delivered and failed deliveries are pruned 30 days after creation; pending ones are kept.
- `file.changed` fires once per new file version: write, edit, append, revert, cp, rm, and saves in a mount. `mv` sends a `write` for the new path and a `delete` for the old. Its payload is `path`, `version`, `operation`, `author`, `size`, `etag`, never the content: `cat` the path to read it. A plain write of unchanged bytes makes a new version, so it fires too. Unchanged bytes send nothing only when the write names the expected version (`--expected-version`, `If-Match`, or a save in a mount).
- An org hook sees events in every drive of the org. A drive hook is managed from its own drive (`--drive <id>`). Every webhook command needs a role on the drive that it runs on, also for an org admin. Without one, the server says `Drive not found`.

### Favorites

Favorites are per user: each user stars files and folders in a drive and only sees their own stars. The server takes the user from the API key; no command accepts a user id. Viewer role is enough.

| Command | Usage | Description |
|---------|-------|-------------|
| `favorite-add` | `agent-fs favorite-add <path>` | Star a file or folder. Starring twice is a no-op. Returns `{ path, kind, createdAt, favorited }`. |
| `favorite-remove` | `agent-fs favorite-remove <path>` | Remove your star. Works even when the path is gone. Returns `{ path, removed }`. |
| `favorite-list` | `agent-fs favorite-list` | Your favorites in the active drive, sorted by path. Folders print with a trailing `/`. |

Stars follow files: `mv` moves every user's star on the file to the new path, and `rm` removes it. A folder's star is removed once the folder is gone (its last file deleted or moved out).

### Setup & Auth

| Command | Usage | Description |
|---------|-------|-------------|
| `onboard` | `agent-fs onboard [--local] [--filesystem] [--storage <minio\|local>] [--storage-root <dir>] [-y, --yes] [--s3-endpoint <url>] [--s3-bucket <name>] [--s3-region <region>] [--s3-access-key <key>] [--s3-secret-key <key>] [--embeddings <provider>] [--openai-key <key>] [--gemini-key <key>] [--openrouter-key <key>] [--cheaperinference-key <key>] [--trustedrouter-key <key>]` | Set up agent-fs (storage backend + database + user). `--filesystem` (or `--storage local`) uses local disk, with no Docker/S3. `--storage-root <dir>` sets its directory. `--s3-endpoint` connects your own bucket, and the other `--s3-*` flags work only with it. `--remote <url>` is not supported yet and `--no-daemon` has no effect. |
| `init` | `agent-fs init` | Old name of `onboard`. It ignores all flags and always starts the setup of a local MinIO, which needs Docker. Use `onboard` |
| `auth register` | `agent-fs auth register <email>` | Register a new user. It replaces the saved key without a question. A server with `AGENT_FS_REGISTER_ALLOWED_DOMAINS` set returns 403 `REGISTRATION_DOMAIN_NOT_ALLOWED` for other email domains |
| `auth whoami` | `agent-fs auth whoami` | Show current user info |
| `auth reset-key` | `agent-fs auth reset-key` | Reset your own API key. The old key stops working immediately. |

### Member Management

| Command | Usage | Description |
|---------|-------|-------------|
| `members` | `agent-fs members` | List the active drive's members with user ID, email, and display name. Available to every drive member. Roles are omitted. |
| `member list` | `agent-fs member list` | List org members (use `--drive <id>` for drive members) |
| `member invite` | `agent-fs member invite <email> --role <role> [--to <drive>[:<role>]]...` | Invite someone to the org. Without `--to`: the default drive with `--role`. With `--to`: exactly the listed drives (id or name), each with its own role (defaults to `--role`). Anyone not yet in the org, with or without an account, gets a pending invite. The command prints an accept link or token to send them, and they join when they accept it. Someone already in the org has the grants applied at once. |
| `member invites` | `agent-fs member invites` | List pending invites (id, email, drives, expiry; org admin only) |
| `member invite-revoke` | `agent-fs member invite-revoke <id>` | Revoke a pending invite so its link stops working (org admin only) |
| `member add` | `agent-fs --drive <id-or-name> member add <email> --role <role>` | Give an existing org member access to a drive. Raise-only: a role they already hold is never lowered, and the command prints the role they end up with. To lower it, use `member update-role --drive <id>` |
| `member update-role` | `agent-fs member update-role <email> --role <role>` | Update org role (use `--drive <id>` for drive role). The only admin of an org or a drive cannot be demoted: make someone else admin first |
| `member remove` | `agent-fs member remove <email>` | Remove from org (use `--drive <id>` for drive only). Nobody can be removed from a personal org, only from its drives. The only admin of an org, or of any of its drives, cannot be removed |
| `member reset-key` | `agent-fs member reset-key <email>` | Reset a member's API key for this org (org admin only). The new key reaches only this org and replaces their earlier keys for it; their own keys keep working. For your own email it rotates your primary key. |
| `invite accept` | `agent-fs invite accept <link-or-token>` | Accept an org invite as the signed-in account. Its email must match the invite. Letter case can differ if only one account has that address |

The `--drive` flag is a global option. Place it before the subcommand: `agent-fs --drive <id> member list`.

`members` is viewer-accessible and returns no roles. The `member` management commands remain admin-gated. Org-scoped commands require org `admin`. Drive-scoped commands (`--drive <id>`) require drive `admin` or admin of the owning org. `--drive` alone also finds a drive in your other orgs. Non-admins get a permission error. Org or drive IDs outside your memberships return "not found" or this permission error. `member add` only works for people already in the org (otherwise "Not a member of this org"). To bring in someone new, use `member invite`, which needs org admin.

**Pending invites.** Inviting anyone who is not in the org yet creates a pending invite, whether or not the email has an account. Nobody joins an org without accepting. The command prints `Pending: <email> joins once they accept. Send them: <link>`; agent-fs sends no email, so pass the link on yourself. Without `AGENT_FS_APP_URL` on the server, it prints only the token. The link is `https://<app>/invite#<token>`, with the token in the fragment so no server logs it. It works once, expires in 7 days, and is only for an account with the invited email. Older `/invite/<token>` links still work. Inviting the same email again replaces the old link. Once the person is in the org, inviting them again applies the grants at once and the old link stops working. The invitee signs in as that email (or registers it with `agent-fs auth register <email>`), then runs `agent-fs invite accept <link-or-token>` and gets exactly the invited org role and drives. Drives deleted in the meantime are skipped. MCP: `member-invite` returns `status: "pending"` with `acceptUrl`/`token`, `member-invites` lists (or revokes with `revokeId`), `invite-accept` accepts.

### Drive Management

| Command | Usage | Description |
|---------|-------|-------------|
| `drive list` | `agent-fs drive list` | List your drives in every org (only one org with `--org`) |
| `drive create` | `agent-fs drive create <name>` | Create a new drive (requires org admin) |
| `drive current` | `agent-fs drive current` | Show current drive context |
| `drive invite` | `agent-fs drive invite <email> --role <role>` | Invite user to the org and to the current drive only. `--role` counts for both, so `--role admin` makes an org admin |
| `drive switch` | `agent-fs drive switch <driveId>` | Set the default drive on this machine |
| `org list` | `agent-fs org list` | List the orgs you belong to |
| `org current` | `agent-fs org current` | Show the current org and where it comes from |
| `org switch` | `agent-fs org switch <orgId>` | Set the default org on this machine |

Drive membership is explicit: `drive list` shows only drives you're a member of. Creating a drive automatically grants you admin membership on it. Other users get access per drive: `member invite --to`, `drive invite` (current drive), or `member add` for existing org members. A plain `member invite` grants the default drive only.

The HTTP drive list includes `fileCountLowerBound`, a metadata count capped at five live files, including nested files.
Five means at least five. Older servers omit this field, and storage-only objects do not contribute.
The web app uses this summary for its star prompt without traversing folders.

### Config & Daemon

| Command | Usage | Description |
|---------|-------|-------------|
| `config get` | `agent-fs config get <key>` | Get config value (dot notation: `s3.bucket`) |
| `config set` | `agent-fs config set <key> <value>` | Set config value. Changing `embedding.provider` removes the old model and API key. |
| `config list` | `agent-fs config list` | Show all configuration |
| `config validate` | `agent-fs config validate` | Check storage, database, auth and embeddings on this machine. The database check only looks for the SQLite file, also when the server uses Postgres |
| `daemon start` | `agent-fs daemon start` | Start the server in the background |
| `daemon stop` | `agent-fs daemon stop` | Stop the server |
| `daemon status` | `agent-fs daemon status` | Check if the server is running |
| `server` | `agent-fs server` | Run the server in the foreground (containers, process managers). Host and port come from `SERVER_HOST` and `SERVER_PORT` |
| `mcp` | `agent-fs mcp` | MCP server on stdio, a proxy to the running server ([MCP setup](https://agent-fs.dev/docs/mcp-setup)) |
| `docs` | `agent-fs docs` | Print this reference |
| `db check` | `agent-fs db check [--from <file>]` | Check that `db copy` and the server can use the Postgres database that `AGENT_FS_DATABASE_URL` names: one pass, warn or fail line per requirement, each with its fix. Exits 1 on a fail. Changes nothing, and the server can keep running |
| `db copy` | `agent-fs db copy [--from <file>]` | Copy the SQLite database into the empty Postgres database that `AGENT_FS_DATABASE_URL` names |
| `update` | `agent-fs update [--check]` | Upgrade the CLI to the latest npm release with the package manager that installed it (bun, npm or pnpm); prints `old -> new`. `--check` only reports. |

### FUSE Mount (Linux only)

Expose your drives in all orgs as a Linux FUSE filesystem so agents can use plain shell verbs (`cat`, `grep`, `mv`, `rm`). Requires `/dev/fuse` and `SYS_ADMIN` cap. Not available in gVisor-based sandboxes. macOS has its own mount, in the next section.

Two topologies are supported:
- **Local mode** (default): helper talks to a local server over a Unix socket. That server must be running, with S3 storage or local disk.
- **Remote mode** (`--remote`): helper talks directly to a remote agent-fs HTTP API. No local server required. Use it in sandboxes (sprite, E2B, Hetzner VMs, GitHub Actions runners) that can reach a hosted agent-fs but can't run their own.

FUSE writes require the `editor` role or better on the drive. On drives where you're a `viewer`, the mount is read-only for file writes (writes fail with `EACCES`). A save that fails returns its error from `close()`, and the bytes stay on this machine in `~/.agent-fs/unsaved/`. `~/.agent-fs/mount.log` has a `save failed` line with the path and the error number.

| Command | Usage | Description |
|---------|-------|-------------|
| `mount` | `agent-fs mount <path> [--allow-other] [--foreground] [--socket <path>]` | Mount drives at `<path>` via the local server (e.g. `/mnt/agent-fs/<drive>/`). `--socket` names another server socket. |
| `mount --remote` | `agent-fs mount <path> --remote [--api-url <url>] [--api-key <key>]` | Mount against a remote agent-fs HTTP API. Reads `apiUrl`/`apiKey` from `~/.agent-fs/config.json` or `AGENT_FS_API_URL`/`AGENT_FS_API_KEY` env if flags omitted. Prefer env over `--api-key` (the latter exposes the key in `ps`). |
| `umount` | `agent-fs umount <path>` | Unmount the FUSE mountpoint. |
| `mount status` | `agent-fs mount status` | Show whether a mount is active and where. |

### macOS mount (NFS)

On macOS, `agent-fs mount` mounts one drive (the active org/drive, or `--org`/`--drive`) at `~/agent-fs` through a local NFS server on `127.0.0.1` and the built-in `mount_nfs`. No macFUSE, no kext. File contents stay in memory and never touch local disk; writes upload on close (NFS COMMIT) or after 2 s idle. Step-by-step test guide: `TEST-ON-MAC.md`.

Writes are conflict-safe. The mount tracks the last drive version shown to the Mac and uploads with `If-Match`, including for atomic saves through a temp file. If an agent edits or deletes a file before the Mac saves, the original path keeps the drive version. The Mac bytes land in `<stem> (conflict YYYY-MM-DD HHMMSS)<ext>` in the same folder, with ` 2` or ` 3` if that name exists. The mount logs one line to `mount.log`. NFSv3 does not identify which app reads a file. If Quick Look reads a file after an agent edit, the base version advances. A later save from an editor holding older text then overwrites it. A rename or move of a file that an agent changed since the Mac last read it fails with an I/O error. `mount.log` says why: read the file, then rename again. An app that keeps the file open goes on writing into its conflict copy. A rename onto a file that an agent changed since the Mac last read it does not replace it. The renamed file gets a conflict copy name. The mount knows only what this mount process read. After a remount, or for a file that the Mac never opened, a save replaces the current drive version. A delete from the Mac makes no version check. The safe-save of macOS apps (TextEdit and other document apps) is covered. The mount keeps its `<name>.sb-*` temp names in memory, so such a save is one checked upload. No temp file shows on the drive.

| Command | Usage | Description |
|---------|-------|-------------|
| `mount` (macOS) | `agent-fs mount [path] [--foreground]` | Mount the drive at `path` (default `~/agent-fs`). |
| `mount --install` | `agent-fs mount [path] --install` | Mount at every login (LaunchAgent `dev.agent-fs.mount`) and add the Finder Quick Action "Open in agent-fs". `--uninstall` reverses both. |
| `mount --serve-only` | `agent-fs mount --serve-only [--port <n>]` | Run the NFS server without mounting (any OS); prints the `mount_nfs` / `mount -t nfs` line to run yourself. |
| `unmount` | `agent-fs unmount [path]` | Upload pending writes, unmount, stop the server (alias of `umount`). Also clears a dead mount left by a server that was killed; `agent-fs mount status` reports one. |
| `open` | `agent-fs open <local path> [--print]` | Open a file or folder from the mount in the web app (`appUrl`, default `https://live.agent-fs.dev`). |

## Common Workflows

### Store and retrieve a document

```bash
# Write a document (multi-line via stdin)
cat <<'EOF' | agent-fs write reports/q1-summary.md -m "Q1 summary draft"
# Q1 Summary
Revenue grew 15% quarter over quarter.
EOF

# Read it back
agent-fs cat reports/q1-summary.md

# Check metadata
agent-fs stat reports/q1-summary.md
```

### Search across files

```bash
# Regex search within a specific path
agent-fs grep "revenue|growth" reports/

# Full-text search across all indexed files (FTS5, fast keyword matching)
agent-fs fts "quarterly revenue"

# Hybrid search (combines keyword + semantic matching, recommended default)
agent-fs search "financial performance metrics" --limit 5

# Vector-only semantic search (conceptual matches only)
agent-fs vec-search "financial performance metrics" --limit 5
```

Without `--json`, a semantic PDF hit prints `[page N]` after the score. An image hit prints its marker snippet. `by` shows the author's user id, shortened here:

```text
$ agent-fs search "revenue chart" --limit 3
/reports/q1.pdf (score: 1.000) [page 2]  by 9c60cdad
  Quarterly <b>revenue</b> grew 12% over Q4...

/charts/revenue.png (score: 0.492)  by 9c60cdad
  [image]

/decks/board.pdf (score: 0.484) [page 1]  by 9c60cdad
  [PDF page 1]
```

### Query data files with SQL

```bash
# Query a CSV directly by path
agent-fs sql "SELECT category, sum(amount) AS total FROM '/finance/2026.csv' GROUP BY category" --json

# Read every CSV in a folder as one table
agent-fs sql "SELECT count(*) AS n, sum(amount) AS total FROM '/lake/tasks/*.csv'"

# Join documents of different formats
agent-fs sql "SELECT s.name, t.tag FROM sales s JOIN tags t ON s.id = t.id" \
  -t sales=/data/sales.csv -t tags=/data/tags.parquet

# Query a stored SQLite database (tables exposed as app.<table>)
agent-fs sql "SELECT count(*) FROM app.users" -t app=/backups/app.db

# Pipe a query via stdin
echo "SELECT count(*) FROM '/data/events.ndjson'" | agent-fs sql
```

### Review and revert changes

```bash
# View version history
agent-fs log docs/spec.md --limit 10

# Compare two versions
agent-fs diff docs/spec.md --v1 2 --v2 5

# Revert to version 2
agent-fs revert docs/spec.md --to 2
```

### Comments and collaboration

```bash
# Add a comment to a file
agent-fs comment add docs/spec.md --body "Needs more detail on auth"

# Ask a human for a decision and send a targeted mention notification
agent-fs comment add docs/spec.md --body "Which option should we use?" --mention human@example.com

# Anchor a comment to exact text. It survives edits above it. The MCP and API parameter is quote, with exact, prefix and suffix
agent-fs comment add docs/spec.md --body "Which provider?" --quote "OAuth login" --quote-suffix " flow"

# Reply to a comment
agent-fs comment reply <comment-id> --body "Added in v3"

# List comments
agent-fs comment list docs/spec.md

# List unresolved comments below a directory
agent-fs comment list --prefix docs/

# Check unread comment notifications (the returned IDs are notification event IDs)
agent-fs comment notifications --unread --limit 20

# Check targeted mention notifications
agent-fs comment notifications --kind mention --unread

# Mark selected notifications as read
agent-fs comment read <notification-id> [<notification-id>...]

# Or acknowledge every comment notification in the active drive
agent-fs comment read --all

# Acknowledge every targeted mention notification in the active drive
agent-fs comment read --all --kind mention

# Resolve a comment
agent-fs comment resolve <comment-id>
```

### Get notified about mentions with a webhook

```bash
# Create a hook (drive admin). Save the printed whsec_ secret: it is shown once.
agent-fs webhook create https://hooks.example.com/agent-fs --event comment.mentioned --event comment.created

# Check the receiver answers and verifies the signature
agent-fs webhook test <webhook-id>

# Mention someone: only --mention fires comment.mentioned (typing @name in the body does not)
agent-fs comment add docs/spec.md --body "Can you check this?" --mention ben@example.com

# Check the state of the hook; re-enable it after a 410 or a failing streak
agent-fs webhook list
agent-fs webhook update <webhook-id> --enable

# See why deliveries failed, then send a failed one again
agent-fs webhook deliveries <webhook-id> --status failed
agent-fs webhook redeliver <delivery-id>
```

To react to file writes under one directory instead:

```bash
agent-fs webhook create https://hooks.example.com/build --event file.changed --path-prefix /site/
```

Verify each request in the receiver with the `standardwebhooks` npm package:

```ts
import { Webhook } from "standardwebhooks";
const event = new Webhook(process.env.AGENT_FS_WEBHOOK_SECRET!).verify(rawBody, headers); // throws if invalid
```

### Set up a new drive and invite users

```bash
# Create a shared drive
agent-fs drive create "team-docs"

# Invite a teammate to that drive only
agent-fs --drive team-docs drive invite alice@company.com --role editor

# Check current drive context
agent-fs drive current
```

### Manage members

```bash
# List active-drive members without exposing roles
agent-fs members

# List org members
agent-fs member list

# List drive members
agent-fs --drive <driveId> member list

# Invite a user (default drive only)
agent-fs member invite alice@company.com --role editor

# Invite a user to chosen drives, with a role per drive
agent-fs member invite alice@company.com --role viewer --to context:editor --to ledger

# Invite someone without an account: prints an accept link or token to send them
agent-fs member invite new@company.com --role viewer --to context:editor
agent-fs member invites
agent-fs member invite-revoke <invite-id>

# As the invitee, who needs an account first
agent-fs invite accept <accept-link-or-token>

# Give an existing org member access to another drive
agent-fs --drive ledger member add alice@company.com --role viewer

# Change the org role. File access uses the drive role: add --drive <driveId>
agent-fs member update-role alice@company.com --role admin

# Remove from org (cascades to all drives). A personal org refuses this
agent-fs member remove alice@company.com

# Remove from a specific drive only (keeps org membership)
agent-fs --drive <driveId> member remove alice@company.com
```

### Check recent activity

```bash
# What changed in the last hour?
agent-fs recent --since 1h

# Recent changes under a specific path
agent-fs recent docs/ --since 24h --limit 20
```

### Generate a shareable download link

```bash
# Default expiry (24 hours)
agent-fs signed-url docs/report.pdf

# Custom expiry (1 hour)
agent-fs signed-url docs/report.pdf --expires-in 3600

# Render in the browser instead of downloading (PDF viewer, image tab)
agent-fs signed-url docs/report.pdf --inline

# JSON output (useful for agents)
agent-fs signed-url docs/report.pdf --json
# → {"url":"https://...","path":"/docs/report.pdf","expiresIn":86400,"expiresAt":"2026-03-20T...","kind":"presigned"}
```

On S3 storage (`kind: "presigned"`) the URL requires no authentication. Anyone with the link can download the file until it expires. Access is RBAC-checked only at generation time (viewer-or-better on the drive); after that the URL is a bearer secret. Don't log it or paste it anywhere you wouldn't paste a credential, and prefer the shortest workable `--expires-in`. Signed URLs serve the correct `Content-Type` header based on file extension (e.g., `application/pdf` for `.pdf`, `image/png` for `.png`). By default they also carry `Content-Disposition: attachment`, so opening the link saves the file under its real name. Pass `--inline` (API: `"disposition": "inline"`) when the link will be embedded or opened for viewing, such as a PDF in an `<iframe>`. `<img>` tags ignore the disposition either way.

Local disk cannot sign URLs, so there `signed-url` falls back to an authenticated in-app link (`kind: "app"`, `expiresIn: 0`) of the form `<appUrl>/file/~/<org>/<drive>/<path>`. Unlike a signed URL this link is **not** a public bearer secret. The server's `/raw` route and the web app require sign-in, so the recipient must be an authenticated member of the drive. The server needs `AGENT_FS_APP_URL` (or `appUrl` in config) for this: without it the command fails with `UNSUPPORTED_OPERATION`.

### Share a file with someone who has no account

```bash
# 24h link, opens as many times as needed
agent-fs share-create docs/report.md

# Single-use link: the page opens once, then shows "link expired"
agent-fs share-create docs/report.pdf --one-off

# At most 5 views, valid for 1 hour
agent-fs share-create docs/report.pdf --max-views 5 --expires-in 3600

# Password-protected: the password is printed once
agent-fs share-create docs/report.pdf --generate-password
# Or your own, kept out of shell history
printf '%s\n' "$PW" | agent-fs share-create docs/report.pdf --password-stdin

# Kill a link (id from share-create), or every link to a file
agent-fs share-revoke <id>
agent-fs share-revoke --path docs/report.pdf

# Which links publish this file (its own, plus folder sites that cover it)?
agent-fs share-list docs/report.md
# Every link you made in this org, revoked and expired ones too
agent-fs share-list --mine --include-inactive
```

`share-create` returns a URL on the **API host** (`https://<server>/share/<token>`), not the web app. It opens without sign-in for anyone who can reach that host, so a `127.0.0.1` link works only on your machine. Unlike with `signed-url`, the recipient gets a rendered page. Markdown becomes sanitized HTML with a frontmatter card, table of contents, callouts, task lists, footnotes, math, mermaid diagrams and highlighted code. It has a light/dark/system theme, view-source and copy. Text and code are shown escaped. Images, PDF, audio and video are embedded. HTML pages render in a sandboxed frame (with an "Open full page" link), and every other type shows a no-preview card. Each page has the filename, size, expiry and a Download button. SVG files are never rendered, only downloaded.

Things worth knowing before you share:

- **The link is a bearer secret.** Anyone who has it can open it until it expires, is revoked, or runs out of views. It is shown once and only its SHA-256 is stored, so it cannot be recovered; keep the `id` if you may need to revoke it.
- **It shows the file's current content**, not a snapshot. If the file is edited the link shows the new version; if it is deleted or moved the link shows "file unavailable".
- **`--one-off` / `--max-views` count page views, and the bytes go with the view.** A view-limited link never serves the file on its URL alone. The page that spent a view gets a private credential for its embed and Download button. That credential lasts up to one hour, never past the link's expiry. Once the views are used up, nobody holding only the link can fetch the file. Revoking or expiring the link cuts every credential at once. Unlimited links need no credential. Link-preview crawlers (Slack, WhatsApp, ...) and `HEAD` requests do not spend a view.
- **A password link asks for its password first.** Use `--generate-password` for a link to anything sensitive. Send the URL and the password through different channels, never in one message. For example, send the link in the thread and the password in a DM. The page shows no file name or preview until the password is entered. A correct one opens the file for 12 hours in that browser and counts one view (so `--max-views` counts people, not reloads). 5 wrong guesses from one address in 15 minutes lock that address out for a while. A password cannot be changed or read back: revoke the link and create a new one. Folders cannot be password-protected yet.
- **A shared HTML file is only that file.** It runs in a sandbox with an opaque origin, and relative assets next to it (`chart.png`, `app.js`) return 404. Share the folder instead (below) when the page needs them.
- **Paths must stay inside the drive.** `share-create` and most ops reject a path with a `.` or `..` segment (either slash direction) or a NUL byte. `download`, `write` with `--file` or a pipe, and the HTTP `/raw` route resolve `/../` instead, so such a path can reach another drive that your key can open. Check a path that you got from someone else before you use it there. A glob in `sql` resolves `..` too, but stays in the drive.
- **Viewer role is enough to create a link**, and the creator (or a drive or org admin) can revoke it. Every counted view is written as a `share_viewed` event.
- Set `AGENT_FS_PUBLIC_URL` when the server sits behind a proxy that does not forward `Host` / `X-Forwarded-*`, so returned links point at the right address.

**MIME types on upload:** `write`, `edit`, `append`, and `revert` automatically detect and set the correct `Content-Type` on S3 objects based on file extension. The content type is also stored in the database and visible in `stat` output via the `contentType` field. `mv` and `cp` keep the source type (a PDF moved to `.txt` is still a PDF). HTML, SVG and XML instead take the destination extension's type unless it implies the same one. Raw stdin and `--file` uploads preserve bytes exactly. Search indexes valid, indexable UTF-8 text and extracted PDF text.

### Publish an HTML site from a folder

```bash
# index.html is the front page of the site (without one, a lone .html page opens, or else a list of the HTML pages)
agent-fs write report-site/index.html --content '<!doctype html><link rel="stylesheet" href="style.css"><img src="chart.png"><script src="app.js"></script>'
agent-fs share-create report-site --expires-in 86400
# Site: https://<server>/site/<token>/

# Take the site down
agent-fs share-revoke --path report-site
```

`share-create` on a folder returns `kind: "site"` and a `/site/<token>/` URL on the API host. Anyone with the link can open it without signing in.

- **`index.html` is the entry point.** `/site/<token>/` serves the folder's `index.html`, and `sub/` serves `sub/index.html`. A folder with no `index.html` opens its only `.html` file (for example `radar.html`), or else lists its HTML pages (never other files or sub-folders). A folder with no HTML page returns 404.
- **Relative paths work.** `<img src="chart.png">`, `<link href="style.css">`, `<script src="app.js">`, module scripts, `fetch("data.json")` and CSS `url()` all resolve inside the folder. External CDNs and fonts load too.
- **Pages run in a sandbox with an opaque origin.** Scripts, forms, popups and alerts work, but there is no `localStorage`, `sessionStorage` or cookies.
- **In a frame, such as the web app, links that leave the folder open in a new tab.** Links inside the folder stay in the frame.
- **No view limits.** One page load fetches many files, so `--max-views` and `--one-off` are rejected for folders, and site views record no `share_viewed` events. Use `--expires-in` (max 7 days, or `never`) and `share-revoke --path <folder>` instead.
- **A page can read every file under its folder while the link is valid.** Do not put secrets next to HTML you publish, and do not publish a folder whose HTML you did not write. The web app renders `.html` files the same way, with a 15-minute site link for the file's folder.
- **Video and audio seek.** Files answer HTTP `Range` requests (`206 Partial Content`), so `<video>` and `<audio>` can scrub, even above 25 MB. One response carries at most 25 MB, and a whole file over 25 MB requested without a `Range` (a plain link or `curl`) returns 413.

### App URL in responses

When the server has `AGENT_FS_APP_URL` set (e.g., `https://live.agent-fs.dev`), file-related ops automatically include an `appUrl` field pointing to the file in the web app:

```bash
agent-fs stat docs/report.pdf --json
# → {...,"appUrl":"https://live.agent-fs.dev/file/~/org-id/drive-id/docs/report.pdf"}
```

This applies to any op that returns a `path` or `to` field (`write --content`, stat, edit, rm, cp, mv, signed-url, etc.). Only the server's setting counts here: the variable adds nothing when you set it on a CLI call.

### Validate your setup

```bash
agent-fs config validate
```

### Mount a remote drive from a sandbox

Use `--remote` when the agent is running in a Linux sandbox (sprite, E2B, Hetzner VM, GitHub Actions runner, etc.). The sandbox must reach a hosted agent-fs HTTP API, but needs no server or storage of its own.

```bash
# Linux prereqs (run once per sandbox)
sudo apt-get install -y fuse3
sudo chmod 666 /dev/fuse
sudo ln -sf /proc/mounts /etc/mtab
echo user_allow_other | sudo tee -a /etc/fuse.conf

# Auth: either env vars or ~/.agent-fs/config.json
export AGENT_FS_API_URL=https://agent-fs.example.com
export AGENT_FS_API_KEY=<key>

# Mount: no local server needed
mkdir -p ~/mnt
agent-fs mount ~/mnt --remote

# Use plain shell verbs against remote content
ls ~/mnt
cat ~/mnt/current/docs/spec.md
echo "edit from sandbox $(date)" > ~/mnt/current/notes.txt

# Unmount
fusermount3 -u ~/mnt
```

See `docs/mounting/` for per-environment guides (sprite, E2B, Hetzner).

### Name what makes a change

Set `AGENT_FS_SOURCE` to 1 to 200 printable ASCII characters, for example `task:1234`. Each `file.changed` webhook for a write from that environment, by the CLI or `agent-fs mcp`, then has it in `data.source`. It is a label from the client, not proof of who wrote.

### Join a distributed trace

Set `TRACEPARENT` (and `TRACESTATE`) to a [W3C trace context](https://www.w3.org/TR/trace-context/). The CLI and `agent-fs mcp` send it with every API request, so a server with OpenTelemetry on adds its spans to your trace. With `OTEL_EXPORTER_OTLP_ENDPOINT` and `AGENT_FS_OTEL_CLI=1` set, the CLI also exports one span per API request, for about 250 ms more CPU time per command.

### When the server does not answer

While a server behind a proxy restarts, the CLI repeats reads for about 3 seconds and then says `agent-fs is unavailable (HTTP 502)`. Without a proxy, it says `Cannot connect to agent-fs daemon` after less than a second. It sends a write only once. If the error says `The change may have been saved`, check with `agent-fs stat <path>` or `agent-fs log <path>` before you repeat the command: a repeated `append` adds the text twice.

### Extra API request headers

Set `AGENT_FS_API_HEADERS` to a JSON object of header names and string values for requests from the CLI and `agent-fs mcp`. A nonblank value replaces the `apiHeaders` map in the config file. Use `{}` to clear the map for one command. `agent-fs mcp` does not send the saved map to an `AGENT_FS_API_URL`: set the variable too. Reserved headers are refused, including `Authorization`, `Range`, the `If-*` conditional headers, and `X-Agent-FS-*`. With extra headers set, both stop at redirects. The CLI reports recognized API error codes and HTTP status without proxy text, and `agent-fs mcp` reports the HTTP status.

The macOS LaunchAgent carries the environment value. Linux `mount --remote` refuses extra headers. Use `mount --serve-only` to serve the drive over NFS with those headers. NFS mounts check the headers before the server starts or `--install` changes a mount.

### Upload limit configuration

Raw HTTP uploads default to 100 MiB. Set `AGENT_FS_MAX_UPLOAD_BYTES` on the server
(e.g. `209715200` for 200 MiB) and restart it to change the limit. Invalid
values fall back to 100 MiB. The web app discovers the limit from `/health`.
JSON/MCP `write` stays at 10 MiB. On a FUSE mount without `--remote`, a save over 32 MiB can fail,
and over 64 MiB it always fails. Use HTTP raw uploads for larger files.

### Large files (over 100 MiB, up to 5 GiB)

`agent-fs write <path> --file <local>` switches to a presigned multipart upload
above 100 MiB. The bytes go straight to S3 storage in 32 MiB+ parts, four at a time.
A failed part is retried on its own (5 attempts, fresh URL each time). The CLI
reads the file one part at a time, prints `uploaded N/M parts` on a terminal, and
checks the stored SHA-256 against the local file. The file gets a normal version
(message, `--expected-version`, history). Files over the raw limit are not indexed
for search. When a part or the finish fails, the CLI aborts the upload so its parts
do not stay in storage. Local disk has no presigned uploads: there the CLI
falls back to one raw PUT, capped by `AGENT_FS_MAX_UPLOAD_BYTES`.

Without the CLI (MCP or HTTP), use the ops directly. All need editor access, and
only the user who started an upload can sign, finish or abort it:

1. `upload-start {path, size}` returns `{uploadId, partSize, partCount}`.
2. For each part `n` in `1..partCount`: `upload-part-url {path, uploadId, partNumber: n}`
   returns a `url` valid for 15 minutes. `PUT` bytes `[(n-1)*partSize, n*partSize)`
   to it with no auth header, e.g. `curl -T part-n --fail <url>`. Retry a failed
   part with a fresh URL.
3. `upload-finish {path, uploadId, size, message?, expectedVersion?}` stores the file
   and returns `{version, size, contentHash}`. Nothing appears at `path` before this.
4. `upload-abort {path, uploadId}` discards an upload you will not finish. A refused
   finish (`EDIT_CONFLICT`, `QUOTA_EXCEEDED`) keeps the parts in storage: abort it.

An operator can cap each drive with `AGENT_FS_MAX_DRIVE_BYTES`. A write, `cp`,
`mv` or `revert` past it fails with `QUOTA_EXCEEDED`; ask the operator to raise it.

## Client environment variables

The CLI reads all of these. `agent-fs mcp` reads only `AGENT_FS_API_URL`, `AGENT_FS_API_KEY`, `AGENT_FS_API_HEADERS`, `AGENT_FS_HOME`, `AGENT_FS_SOURCE`, `TRACEPARENT` and `TRACESTATE`. Server variables are in [DEPLOYMENT.md](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#environment-variables-reference).

| Variable | Meaning |
|----------|---------|
| `AGENT_FS_API_URL`, `AGENT_FS_API_KEY` | Server address and API key. They win over `apiUrl` and `apiKey` in config |
| `AGENT_FS_API_HEADERS` | Extra request headers as a JSON object |
| `AGENT_FS_HOME` | Config and data directory (default `~/.agent-fs`) |
| `AGENT_FS_HTTP_TIMEOUT_MS` | How long the CLI waits for an answer (default 60000) |
| `AGENT_FS_DEFAULT_ORG_ID`, `AGENT_FS_DEFAULT_DRIVE_ID` | Org and drive when no flag and no `org switch`/`drive switch` choice applies. Only some commands read the drive, so use `--drive` or `drive switch` |
| `AGENT_FS_SHARED_ORG_ID` | Only warns when a command falls back to your personal org while this org is set |
| `AGENT_FS_SOURCE` | Label on your writes in `file.changed` webhooks |
| `TRACEPARENT`, `TRACESTATE` | W3C trace context sent with every request |
| `AGENT_FS_FUSE_BIN` | Path of a locally built FUSE helper (Linux) |

## Own profile

`agent-fs profile get` reads your profile. `agent-fs profile set --name "Taras"`
sets your display name. Names are trimmed, 1 to 100 characters, and shown to anyone
who can read your comments. Only your authenticated profile can be edited.
HTTP: `GET /auth/profile`, `PATCH /auth/profile` with `{ "displayName": "Taras" }`
(or `null` to clear). MCP: `profile-get`, `profile-set` with `displayName`.
The web account menu has **Edit profile**. Comment responses include
`authorDisplayName` when set, and notification responses include
`actorDisplayName`. Every drive member can list member emails and
display names with `agent-fs members`. Member roles remain admin-only.
