# Deployment

This file covers **what gets deployed and where**. For how a release is cut, tagged, and published — plus recovery when a publish fails — see **[RELEASING.md](./RELEASING.md)**.

## Release Process

Releases are automatic: a version change landing on `main` tags and publishes.

```bash
./scripts/release.sh 0.13.0
```

Full process, version-sync rules, and recovery steps: **[RELEASING.md](./RELEASING.md)**.

## npm Package

- **Name:** `@desplega.ai/agent-fs`
- **Scope:** public
- **Runtime:** Bun-only (`engines.bun >= 1.4.0`)
- **Contents:** Bundled CLI (`dist/cli.js`, plus the `dist/chunk-*.js` files it loads on demand for `server`, `mcp`, `onboard` and other local commands). `commander` is bundled, with its licence in `dist/commander.LICENSE`; most other npm dependencies stay external

### just-bash Adapter Package

- **Name:** `@desplega.ai/agent-fs-just-bash`
- **Scope:** public
- **Contents:** ESM TypeScript build exposing `AgentFsFileSystem`, a structurally compatible implementation of the `just-bash` async filesystem interface

### Install

```bash
bun add -g @desplega.ai/agent-fs
agent-fs --help
```

## Build Commands

| Command | Description |
|---------|-------------|
| `bun run build` | Bundle CLI for npm to `packages/cli/dist/cli.js` |

## Manual npm Publish

A last resort for when GitHub Actions itself is broken — see [Publishing from a laptop](./RELEASING.md#publishing-from-a-laptop) in RELEASING.md.

## Live UI (Vercel)

The `live/` app is deployed at `live.agent-fs.dev`. Plausible analytics is opt-in
at build time. Only our hosted deployment sets the flag; self-hosted and local
builds ship with no analytics script by default.

| Environment variable | Default | Description |
|----------------------|---------|-------------|
| `VITE_PLAUSIBLE_ANALYTICS` | Off | Set to `1` or `true` (case-insensitive, whitespace trimmed) to inject the Plausible script and init snippet at build time. |
| `VITE_PLAUSIBLE_SCRIPT_ID` | `4ExgxHDFIoeAnKsDUlJ1U` | Override the Plausible site script ID (the `pa-<id>.js` part). Whitespace is trimmed; empty values use the default. |

To enable production analytics, set `VITE_PLAUSIBLE_ANALYTICS=1` in the Vercel
project for `live` and rebuild/redeploy. Changing these variables requires a new
build. Events report the page as its route template (for example
`/file/~/:orgId/:driveId/*`) with no query string or fragment, and other-origin
URLs as their origin only.

Separately, production builds of `live` send one anonymous `live.session_started`
telemetry event per browser session (see [docs/telemetry.md](./docs/telemetry.md)).
Build with `VITE_ANONYMIZED_TELEMETRY=false` to remove it.

## Docker / GHCR

Pre-built multi-arch images (`linux/amd64`, `linux/arm64`) are published to GHCR on every release.

```bash
docker pull ghcr.io/desplega-ai/agent-fs:latest
docker run -d -p 7433:7433 -v agent-fs-data:/data \
  -e SERVER_HOST=0.0.0.0 \
  -e S3_ENDPOINT=https://<s3-host> -e S3_ACCESS_KEY_ID=<key> -e S3_SECRET_ACCESS_KEY=<secret> -e BUCKET_NAME=<bucket> \
  ghcr.io/desplega-ai/agent-fs:latest
```

The server binds `127.0.0.1` unless `SERVER_HOST` is set, and a published port cannot reach that. Images after 0.18.27 set `SERVER_HOST=0.0.0.0` themselves; 0.18.27 and older need the `-e`. The bucket must already exist: agent-fs does not create it. See [Environment Variables Reference](#environment-variables-reference) for the other S3 settings, or set `AGENT_FS_STORAGE_PROVIDER=local` to keep files under `/data`.

The image's `HEALTHCHECK` calls `GET /health` with bun (the image has no curl). The image ships the CPU build of each native dependency for its own architecture only: no CUDA or Vulkan llama.cpp builds, so local embeddings run on the CPU.

For a self-contained local stack (agent-fs plus MinIO, with the `agentfs` bucket created on first start), run `docker compose up --build` from the repo root. Both services publish on `127.0.0.1` only.

Images are tagged with the full version (`0.2.0`), major.minor (`0.2`), major (`0`), git SHA, and `latest`. Browse available tags at [ghcr.io/desplega-ai/agent-fs](https://github.com/desplega-ai/agent-fs/pkgs/container/agent-fs).

### Live UI image

Each release also publishes `ghcr.io/desplega-ai/agent-fs-live` with the same tags: the `live/` app served by nginx on port 8080 as a non-root user, with `/healthz` for probes. It needs only `/tmp` writable:

```bash
docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges -p 8080:8080 ghcr.io/desplega-ai/agent-fs-live:<version>
```

Use the same `<version>` as your server image, and enter the server URL and API key in the UI. `VITE_*` values are compiled in, so runtime env vars do not configure it. The image is built with `VITE_ANONYMIZED_TELEMETRY=false`, so it sends no telemetry. To opt in, build it with `docker build -f Dockerfile.live --build-arg VITE_ANONYMIZED_TELEMETRY=true .`.

To keep the UI and the API on one origin (no CORS), serve the API under a path prefix such as `/fs` on the UI host, strip the prefix before it reaches the server, and enter `https://<ui-host>/fs` as the endpoint. The API's own routes (`/orgs/...`) collide with the UI's routes, so they cannot share the root. Check an image locally with `bash scripts/smoke-live-image.sh <image>`.

## Fly.io Deployment

### Quick Start (Interactive Script)

The deploy script walks you through app creation, storage provisioning, and deployment:

```bash
git clone https://github.com/desplega-ai/agent-fs && cd agent-fs
bun run scripts/fly-deploy.ts
```

Pass `-y` to accept all defaults (app name `agent-fs`, region `ord`, Tigris storage, `shared-cpu-1x`):

```bash
bun run scripts/fly-deploy.ts -y
```

### Manual Setup

If you prefer to run the `fly` commands yourself:

```bash
# 1. Create the app (uses fly.toml from the repo)
fly launch --no-deploy --copy-config

# 2. Create a persistent volume for SQLite data
fly volumes create agent_fs_data --size 1 --region ord -y

# 2b. Dedicated IPv4: TLS ends in the machine (Caddy, docker/fly/Caddyfile), so Fly
#     routes raw TCP, which its shared IPv4 cannot. Custom domain: point its A/AAAA
#     at the app's IPs and run `fly secrets set AGENT_FS_TLS_EXTRA_HOSTS=<domain>`.
fly ips allocate-v4 --yes

# 3. Provision storage (pick one)

# Option A: Tigris (zero-config, auto-injects AWS_* env vars)
fly storage create

# Option B: BYOK S3-compatible storage
fly secrets set \
  S3_ENDPOINT=https://your-s3-endpoint.com \
  S3_BUCKET=your-bucket \
  S3_ACCESS_KEY_ID=your-key \
  S3_SECRET_ACCESS_KEY=your-secret

# 4. Deploy
fly deploy
```

After deployment, register your first API key:

```bash
curl -X POST https://your-app.fly.dev/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email": "you@example.com"}'
```

### Tigris vs BYOK Storage

| | Tigris | BYOK (Bring Your Own) |
|---|---|---|
| **Setup** | `fly storage create` — zero config | `fly secrets set S3_*=...` |
| **Auth** | Auto-injected `AWS_*` env vars | Manual secret management |
| **Regions** | Globally distributed via Tigris CDN | Depends on your provider |
| **Cost** | Included in Fly.io billing | Separate billing |
| **Use case** | Default — simplest path | When you need a specific provider (AWS S3, Cloudflare R2, MinIO, etc.) |

### Instance Sizing

| Size | CPU | Memory | Use Case |
|------|-----|--------|----------|
| `shared-cpu-1x` | 1 shared | 256–512 MB | Development, personal use |
| `shared-cpu-2x` | 2 shared | 512 MB–1 GB | Small teams, moderate traffic |
| `performance-1x` | 1 dedicated | 2 GB | Production, heavy embedding workloads |

The repo's `fly.toml` uses `performance-1x` with 4 GB.
On `shared-cpu-1x`, a large index exhausted the shared CPU budget and delayed searches and health checks.
`flyctl deploy` applies the `[[vm]]` size on every deploy and overrides manual scaling.
Adjust `[[vm]]` in `fly.toml` or select the instance size when the deploy script prompts you.

## Upgrading to 0.13.1: search index migration

0.13.1 changes how the full-text index is stored. Before, every write (including binary uploads) scanned the whole index twice to find one row, which on a GB-scale index froze the daemon for tens of seconds per write. The new layout keys the index by `(drive, path)`, so writes are constant-time again.

Existing databases migrate themselves on the first start of 0.13.1:

1. **At startup, before listening:** one new index on `content_chunks` is built. This reads the table once. Budget roughly 10-20 s per GB of database on a laptop, several minutes on a `shared-cpu-1x` Fly machine. `/health` is not served during this step.
2. **In the background, after listening:** the old index rows are copied into the new layout in small committed batches. Progress is logged as `search index migration: ...`. A restart resumes where it left off. Search stays complete during the copy: both layouts are queried until the copy finishes. Expect a few multi-second stalls on large indexes (FTS5 merges and the final drop of the old table), then nothing.

Nothing to do by hand. If you prefer the startup cost outside a traffic window, start the new version once off-peak. If search results ever look incomplete after an upgrade, `agent-fs reindex` rebuilds the index from storage.

## Upgrading to 0.16.5: embeddings re-embedded

0.16.5 stores every embedding at unit length, so `vec-search` scores are cosine similarity (1 is identical, about 0.3 is unrelated) instead of `1 / (1 + distance)`. The local model returns vectors with a norm near 23, so the old scores sat near 0.05 for every result.

On the first start, the daemon marks every indexed file `pending` and embeds it again in the background, one file at a time, in the same embedding slots that new writes use. Progress is logged as `embedding migration: ...`, and a restart resumes. Search keeps working meanwhile. The same re-embed runs again whenever the embedding provider changes.

The re-embed pauses after each file so it uses at most a quarter of the CPU time (`AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE`, default `0.25`). Requests run during the pauses. A `shared-cpu-1x` Fly machine gets a guaranteed 1/16 of a core and runs out of burst budget during a long re-embed. The API then answers in seconds and health checks fail. On such a machine, either set `AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE=0.05` or scale up for the run (`fly scale vm performance-1x`), then scale back. Set `1` to run at full speed on a dedicated host.

Text files larger than 2,000,000 characters are not embedded, on write or in the re-embed. Chunking them blocked the daemon for many minutes, and their batch was over the OpenAI request limits anyway. Their status is cleared, like a binary file.

## Upgrading to 0.16.6: local embeddings re-embedded

Only the `local` provider is affected. Before 0.16.6 it embedded in batches of 512 tokens, so a chunk longer than that got a wrong vector. That was 60% of the chunks in a sample corpus. 0.16.6 embeds each chunk in one batch.

On the first start, the daemon re-embeds every file once more, in the background, the same way as in 0.16.5. If the 0.16.5 run has not finished yet, the two runs merge: files still `pending` are embedded once, with the fixed batch. `openai` and `gemini` keep their vectors, and nothing runs for them.

## Upgrading to 0.17.4: image and PDF-page embeddings

EmbeddingGemma 2 indexes PNG, JPEG, WebP, and GIF files with a paced background job.
It also renders and embeds the first 3 pages of each PDF.
OpenAI, Gemini, and nomic skip image work.
PDF text remains searchable with every provider.

The image job uses the text migration CPU share, `AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE` (default `0.25`), at boot and after writes.
The job runs after the text migration.
Pauses count process CPU time across all cores.
At the default share, measurements were about 26 seconds per image on an M2 Pro.
A 2 GB arm64 container took about 33 seconds per image.
Allow about one hour for 100 images.
Inference itself takes about 1.6 seconds per image on an M2 Pro.
A share of `1` runs without pauses.
It uses an image token budget of 140.
Measure CPU time and peak RSS on your host before you choose capacity.
The image job loads a separate vision model and disposes it after 60 seconds without image calls.

The Docker image includes `@napi-rs/canvas` for PDF rendering.
For a global CLI install, also run `bun add -g @napi-rs/canvas@1.0.11`.
Without canvas, image files remain searchable, but PDFs receive no page images.
Search results report `kind: "image"` with `[image]` or `[PDF page N]` markers.
Use `agent-fs signed-url <path> --inline` to view the matching file.

## Upgrading to 0.17.3: PDF text is searchable

PDF text is searchable with every embedding provider. At boot, the daemon indexes existing PDFs once in the paced background migration.
With OpenAI or Gemini, this sends extracted PDF text to the provider.
Without an embedding provider, run `agent-fs reindex` in each drive to populate full-text search.

## Upgrading past 0.18.48: HTML is indexed as its text

An `.html` file is indexed as the text a reader sees, without tags, styles, scripts or comments. Full-text search, `grep` and embeddings all use that text.
At boot, the daemon reads existing HTML files again, once, in the paced background migration, and replaces their full-text entries and their embeddings. With OpenAI or Gemini, this sends their text to the provider.
In a drive listed in `AGENT_FS_EMBEDDING_EXCLUDE_DRIVES`, the same pass reads the HTML files and replaces their full-text entries. It sends nothing from that drive to the provider.
Without an embedding provider that pass does not run. The daemon queues existing HTML files at boot, and `agent-fs reindex` in each drive replaces their full-text entries. They stay queued until a daemon with a provider starts and embeds them.
Neither the pass nor `agent-fs reindex` reads an HTML file larger than `AGENT_FS_MAX_UPLOAD_BYTES`, as an upload does not: they remove the file's search entries.
A page that declares `<meta name="robots" content="noindex">` is left out of search and `grep`.

## Vector search cost

The daemon uses HNSW for `vec-search` and the semantic part of `search` on eligible drives.
The largest eligible drive starts first. Other drives start on demand. A drive needs at least 10,000 chunks.

On the first deployment, the daemon builds a graph from existing vectors in SQLite. It does not rerun the embedding model for this step.
Search stays available through exact SQLite scans. A cold scan can take seconds.
A build can take several minutes and compete with inference on single-CPU machines.
During graph file reads and writes, a separate worker can serve exact searches.

### Restarts and disk use

Keep `agent-fs.db.hnsw/` beside `agent-fs.db` on the persistent volume.
The worker saves each graph after its first build and after batches of at least 4,096 additional vectors.
On restart it verifies the checksum and model format against SQLite, loads the graph and adds newer chunks.
If a checkpoint is missing, corrupt, incompatible or has too many deleted entries, the worker rebuilds that graph.
If a save fails, the worker keeps serving the graph from memory.

The worker reserves space for up to 250,000 chunks across all drives. At that limit, float32 vectors alone use about 732 MiB.
Allow additional memory for graph edges, SQLite pages and the embedding model.
Allow enough disk space for both the previous and replacement graph during a save.
The files contain embeddings and can retain deleted entries. Protect them like the database.
You can omit them from backups or remove the cache directory while the daemon is stopped. SQLite remains the source of truth.

### Ranking and fallback

HNSW can miss a nearby file. The worker checks candidate membership and scores live candidates with their original vectors in SQLite.
It also scores up to 32 new chunks while the graph catches up.
Search uses an exact scan during the initial build or a larger backlog, and when too few live candidates remain.
Large requests, follow-up scans with exclusions, unavailable native modules and drives beyond the memory budget also use exact scans.
Set `AGENT_FS_VECTOR_INDEX=exact` and restart the daemon to disable HNSW.

When a dashboard request disconnects, the server skips queued search work. Shared inference continues until the last reader cancels.
A native call already in progress can finish.

0.16.7 had an opt-in `AGENT_FS_VECTOR_INDEX=int8` index. It was slower than the exact scan on a real disk, so 0.16.8 removes it and drops its table on start.

## Upgrading to 0.18.0

Fresh local indexes use EmbeddingGemma 2 when transformers 4.3.1 loads locally.
Otherwise, they use `nomic-embed-text-v1.5`.
Existing nomic indexes stay on nomic, including older indexes without a stored format.
An explicit `EMBEDDING_MODEL` overrides this choice.
OpenAI and Gemini selection stays the same.

Fresh Docker volumes download 339 MB for text during warmup at the first boot, plus 195 MB when image indexing starts.
Plan for 2 GB RAM, or set `EMBEDDING_MODEL=nomic-embed-text-v1.5`.
The daemon boot log names the selected local model and its reason.
`agent-fs config validate` shows the configured model and whether transformers loads locally.

## Upgrading to 0.18.1: chunking and embedding size cap

New writes use new chunk boundaries. Existing chunks stay unchanged.
The chunker change does not trigger re-embedding.
Chunking works offline and does not download a tokenizer.

Set `AGENT_FS_EMBEDDING_MAX_BYTES` to limit text embeddings by UTF-8 bytes after base64 stripping.
The cap accepts a positive integer. Unset or invalid values mean no cap.
For PDFs, the cap measures extracted text, not the PDF file size.
Text over the cap keeps its full-text search index.
The indexer deletes its text chunks and vectors and reports `embeddingStatus: "skipped"`.
Image and PDF-page embeddings stay unchanged.

Restart the daemon after a cap change.
At boot, a changed cap queues skipped files and indexed files larger than the new cap.
This check uses original FTS bytes and can queue extra files that contain base64.
The indexer then applies the new cap.
`reindex` skips files with `skipped` status, as it skips files with `indexed` status.
`stat`, CLI, MCP, and the live file metadata show `skipped`.

## Upgrading to 0.18.2: embedding drive exclusions and base64 stripping

New embeddings strip large base64 payloads except in PDF text. Existing chunks stay until the file changes.

Set `AGENT_FS_EMBEDDING_EXCLUDE_DRIVES` to a comma-separated list of drive IDs, then restart the daemon.
Unset or empty values exclude no drives.
Excluded drives keep FTS. Their text files report `skipped`, and their image status stays NULL.
At boot, the daemon queues newly excluded text files to delete their text vectors and immediately deletes their image chunks and vectors.
When a drive leaves the list, the daemon queues its skipped text files and makes its images eligible again.
The exclusion list, size cap and embedding format can change during the same boot.

## Using EmbeddingGemma 2 (0.17.2)

Set `EMBEDDING_PROVIDER=local` and `EMBEDDING_MODEL=embeddinggemma-2`.
With an empty model setting, fresh indexes use EmbeddingGemma 2 when transformers 4.3.1 loads locally.
Existing nomic indexes stay on nomic.

- First use downloads 339 MB for text into `$AGENT_FS_HOME/models`. Image indexing downloads another 195 MB.
- Text inference uses about 0.5 GB RSS at rest and about 1.1 GB at peak on the measured Mac.
- A model switch re-embeds every indexed file and retries every failed file. `AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE` controls the pace. Search quality drops until the migration finishes.
- For global installs on macOS and Linux (arm64 and amd64), run `bun add -g @desplega.ai/agent-fs`, then `bun add -g @huggingface/transformers@4.3.1`. For PDF page images, also run `bun add -g @napi-rs/canvas@1.0.11`. The Docker image includes all of them.
- `npm i -g` installs are not tested with EmbeddingGemma 2.
- After the first download, the model loads from `$AGENT_FS_HOME/models` without network access.
- Intel Macs lack an `onnxruntime-node` darwin x64 binary. Alpine/musl is also unsupported.

## Upgrading to 0.17.1: failed embeddings retried once

Until 0.17.1 nothing retried a file whose embedding failed. Three causes are fixed:
- Blank text sent an empty request, which providers reject. Blank files are now skipped, like binary files.
- OpenAI got a large file in one request, over its limits of 2,048 inputs and 300,000 tokens. The OpenAI provider now splits a file into several requests.
- A transient error (rate limit, network) left the file failed for good.

Chunking a large file used to block the server for seconds (a 1.4 MB CSV took over 9 s on a laptop), which can fail health checks. Text over 64 KB is now chunked in segments, with a yield to the event loop between them.

On the first start of 0.17.1, every `failed` file is marked `pending` and the background job embeds it again, with the same CPU pacing as a re-embed. This happens once (and again after a provider change). The log names each file that still fails, with the provider error.

## Upgrading to 0.17.0: explicit EMBEDDING_PROVIDER wins

An explicit, non-empty `EMBEDDING_PROVIDER` now takes priority over `OPENAI_API_KEY` and `GEMINI_API_KEY`.
The selected cloud provider uses `embedding.apiKey` first, then its own API key environment variable.
`EMBEDDING_API_KEY` supplies `embedding.apiKey`.
When `EMBEDDING_PROVIDER` names another provider than config.json, agent-fs does not use the model and API key from config.json. `EMBEDDING_MODEL` and `EMBEDDING_API_KEY` still apply.
Production configurations with `EMBEDDING_PROVIDER=openai` and `EMBEDDING_API_KEY` keep the same behavior and vectors.
Without an explicit provider, selection still tries `OPENAI_API_KEY`, `GEMINI_API_KEY`, then the configuration.

## Environment Variables Reference

All environment variables supported by the server. Priority: env vars > config.json > defaults.

| Env Var | Config Path | Default | Notes |
|---------|------------|---------|-------|
| `AGENT_FS_MAX_UPLOAD_BYTES` | — | `104857600` (100 MiB) | Raw upload (`PUT /raw`) limit in bytes; positive safe integer, invalid values use the default. Other routes keep a 50 MiB body limit. Larger files (up to 5 GiB) use presigned multipart uploads on S3/MinIO, which never pass through the server. Restart the daemon after changing. |
| `AGENT_FS_MAX_DRIVE_BYTES` | — | No limit | Storage limit per drive in bytes. Writes, copies, moves and reverts past it fail with `QUOTA_EXCEEDED`. With bucket versioning or local storage, every kept version counts, so deleting files does not free space. Unset or invalid means no limit. |
| `AGENT_FS_HOME` | — | `~/.agent-fs` | Data directory (SQLite DB, logs, pid file) |
| `AGENT_FS_DATABASE_URL` | _(env only)_ | _(unset: SQLite)_ | `postgres://` or `postgresql://` URL. The server then keeps its data in that Postgres database. See [Postgres instead of SQLite](#postgres-instead-of-sqlite). |
| `AWS_ENDPOINT_URL_S3` / `S3_ENDPOINT` | `s3.endpoint` | `http://localhost:9000` | Tigris auto-injects `AWS_ENDPOINT_URL_S3` |
| `AWS_ACCESS_KEY_ID` / `S3_ACCESS_KEY_ID` | `s3.accessKeyId` | — | Tigris auto-injects `AWS_ACCESS_KEY_ID`. Leave both keys unset to use the AWS SDK's default credential chain (EKS Pod Identity, IRSA, ECS or EC2 role, SSO profile). With `AWS_SESSION_TOKEN` set, the `AWS_*` pair also goes to that chain, as temporary credentials. |
| `AWS_SECRET_ACCESS_KEY` / `S3_SECRET_ACCESS_KEY` | `s3.secretAccessKey` | — | Tigris auto-injects `AWS_SECRET_ACCESS_KEY` |
| `BUCKET_NAME` / `S3_BUCKET` | `s3.bucket` | `agentfs` | Tigris auto-injects `BUCKET_NAME` |
| `AWS_REGION` / `S3_REGION` | `s3.region` | `us-east-1` | Tigris auto-injects `AWS_REGION` |
| `S3_PROVIDER` | `s3.provider` | `minio` | Display-only (e.g., `minio`, `tigris`, `r2`) |
| `S3_ENABLE_VERSIONING` | — | _(off)_ | `true` makes the server turn on bucket versioning at boot when it is off. Needed for `revert` and historical `diff`; versioning keeps every overwritten object. |
| `S3_PUBLIC_ENDPOINT` | `s3.publicEndpoint` | _(falls back to `S3_ENDPOINT`)_ | Externally-reachable S3 endpoint used only when generating presigned URLs. Falls back to `S3_ENDPOINT`. |
| `SERVER_PORT` | `server.port` | `7433` | |
| `SERVER_HOST` | `server.host` | `127.0.0.1` | Set to `0.0.0.0` in containers |
| `EMBEDDING_PROVIDER` | `embedding.provider` | `local` | `local`, `openai`, `gemini`, `openrouter`, `cheaperinference`, `trustedrouter`, or `martllm`. A non-empty value takes priority over API key variables. |
| `EMBEDDING_MODEL` | `embedding.model` | (empty) | Selects the local model, OpenRouter, TrustedRouter or MartLLM model (default `openai/text-embedding-3-small`) or Cheaper Inference model (default `text-embedding-3-small`). Hosted models must return 768 dimensions. OpenAI and Gemini ignore it. |
| `EMBEDDING_API_KEY` | `embedding.apiKey` | _(unset)_ | API key for `openai`, `gemini`, `openrouter`, `cheaperinference`, `trustedrouter`, or `martllm`. An explicit provider uses this key before its own API key variable. |
| `OPENROUTER_API_KEY` | _(env only)_ | _(unset)_ | Supplies the key when OpenRouter is selected through `EMBEDDING_PROVIDER` or config and `embedding.apiKey` is empty. Does not select a provider on its own. |
| `CHEAPER_INFERENCE_API_KEY` | _(env only)_ | _(unset)_ | Supplies the key when Cheaper Inference is selected through `EMBEDDING_PROVIDER` or config and `embedding.apiKey` is empty. Does not select a provider on its own. |
| `TRUSTEDROUTER_API_KEY` | _(env only)_ | _(unset)_ | Supplies the key when TrustedRouter is selected through `EMBEDDING_PROVIDER` or config and `embedding.apiKey` is empty. Does not select a provider on its own. |
| `MARTLLM_API_KEY` | _(env only)_ | _(unset)_ | Supplies the key when MartLLM is selected through `EMBEDDING_PROVIDER` or config and `embedding.apiKey` is empty. Does not select a provider on its own. |
| `OPENAI_API_KEY` | _(env only)_ | _(unset)_ | Selects OpenAI when `EMBEDDING_PROVIDER` is absent. Supplies the key for explicit OpenAI when `embedding.apiKey` is empty. |
| `GEMINI_API_KEY` | _(env only)_ | _(unset)_ | Selects Gemini when the explicit provider and `OPENAI_API_KEY` are absent. Supplies the key for explicit Gemini when `embedding.apiKey` is empty. |
| `PORT` / `HOST` | `server.port` / `server.host` | — | Used when `SERVER_PORT` / `SERVER_HOST` are unset. |
| `AGENT_FS_STORAGE_PROVIDER` | `s3.provider` | `minio` | `local` stores files on disk instead of S3. Wins over the config file. |
| `AGENT_FS_LOCAL_ROOT` | `s3.root` | `$AGENT_FS_HOME/storage` | Folder for the `local` provider. |
| `AGENT_FS_APP_URL` | `appUrl` | _(unset)_ | Web app address, e.g. `https://live.agent-fs.dev`. Adds `appUrl` to results, links in invites and webhooks, and lets `signed-url` work on local storage. |
| `AGENT_FS_RATE_LIMIT` | `server.rateLimit.requestsPerMinute` | `3000` | Requests per minute per API key on `/orgs/*`, `/auth/*` and `/mcp`; `0` disables. |
| `AGENT_FS_VECTOR_INDEX` | _(env only)_ | _(unset: HNSW)_ | `exact` turns HNSW off. SQLite only. See [Vector search cost](#vector-search-cost). |
| `AGENT_FS_SQL_*` | _(env only)_ | See [docs/sql.md](./docs/sql.md#sandboxing--limits) | Timeout, size, memory and concurrency limits of the `sql` op. |
| `ANONYMIZED_TELEMETRY` | _(env only)_ | `true` | Set to `false` to stop anonymous usage events. See [docs/telemetry.md](./docs/telemetry.md). |
| `DO_NOT_TRACK` | _(env only)_ | _(unset)_ | Any value except empty, `0`, `false`, `no`, or `off` also stops telemetry. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | _(env only)_ | _(unset)_ | Base URL of an OTLP/HTTP receiver. Turns on OpenTelemetry traces and metrics in the server. See [docs/observability.md](./docs/observability.md) for the other `OTEL_*` variables. |
| `AGENT_FS_PUBLIC_URL` | `server.publicUrl` | _(derived from the request)_ | Public address of this API server (e.g. `https://agent-fs-acme.fly.dev`, or `https://example.com/agent-fs` behind a path prefix), used to build absolute `/share/<token>` and `/site/<token>/` links. Set it when a proxy does not forward `Host` / `X-Forwarded-Proto`, or when the web app reaches the API on a private address: `share-create` then returns `urlSource: "configured"` and the app copies that link as is. It must be an absolute `http`/`https` URL with a host and no credentials, query or fragment; a trailing slash is dropped. An empty or whitespace-only value means unset (an empty variable leaves the config file's `server.publicUrl`); any other invalid value, from either place, stops the server at startup. Without it the app builds links on the address it reaches the API at, which is also what older servers (no `urlSource`) get. |
| `AGENT_FS_SHARE_RATE_LIMIT` | `server.shareRateLimit.requestsPerMinute` | `120` | Per-IP requests per minute for the public `/share/*` routes; `0` disables. Behind a reverse proxy other than Fly, all traffic shares the proxy's address, so raise it. |
| `AGENT_FS_PRESENCE_RATE_LIMIT` | `server.presenceRateLimit.requestsPerMinute` | `1200` | Per-API-key requests per minute for the live UI presence routes (`/orgs/*/drives/*/presence`). They skip the general limit, so cursor updates cannot use up the normal API budget. `0` disables. |
| `AGENT_FS_SITE_RATE_LIMIT` | `server.siteRateLimit.requestsPerMinute` | `600` | Per-IP requests per minute for the public `/site/*` routes (folder shares); `0` disables. One page load fetches many files, so it is higher than the share limit. |
| `AGENT_FS_REGISTER_RATE_LIMIT` | `server.registerRateLimit.requestsPerMinute` | `120` | Per-IP requests per minute for the public `POST /auth/register` route; `0` disables. Behind a reverse proxy other than Fly, all traffic shares the proxy's address, so raise it. |
| `AGENT_FS_REGISTER_ALLOWED_DOMAINS` | _(env only)_ | Open registration | Comma-separated email domains, e.g. `acme.com,acme.io`. When set, `POST /auth/register` accepts only emails whose domain (after the last `@`) exactly matches an entry, case-insensitive; other domains get 403 `REGISTRATION_DOMAIN_NOT_ALLOWED` and emails with no domain get 400 `VALIDATION_ERROR`. The parser trims entries and ignores empty ones. Existing accounts and org invites are unaffected. It limits sign-ups by domain; it does not prove the registrant owns the address. Read on each request. |
| `AGENT_FS_EMBEDDING_MAX_BYTES` | _(env only)_ | No cap | Positive integer limit for text embeddings, in UTF-8 bytes after base64 stripping (except PDF text). Unset or invalid means no cap. Text over the cap keeps full-text search and reports `skipped`. Restart after changes. |
| `AGENT_FS_EMBEDDING_EXCLUDE_DRIVES` | _(env only)_ | No exclusion | Comma-separated drive IDs. The parser trims IDs and ignores empty entries. Excluded drives keep FTS and lose text and image vectors. Text reports `skipped`. Restart after changes. |
| `AGENT_FS_EMBEDDING_MIGRATION_CPU_SHARE` | _(env only)_ | `0.25` | Share of CPU time the text migration and image job may use, above 0 and at most 1. Text pauses after each file. Images pause after each part. `1` runs without pauses. Invalid values use the default. See [Upgrading to 0.16.5](#upgrading-to-0165-embeddings-re-embedded). |
| `AGENT_FS_CLOUD` | _(env only)_ | _(unset)_ | Set to `true` only on servers the agent-fs team hosts. Marks telemetry events with `is_cloud`. |
| `AGENT_FS_WEBHOOK_WORKER` | _(env only)_ | off | `true` or `1` runs the webhook delivery worker. Set it on exactly one process per database. Without it, webhooks can be created and tested and events queue, but nothing is sent. See [docs/webhooks.md](./docs/webhooks.md). |
| `AGENT_FS_WEBHOOK_ALLOWED_HOSTS` | _(env only)_ | _(none)_ | Comma-separated `host[:port]` patterns (a leading `*.` matches subdomains) that webhooks may reach even when private, and over plain `http://`. Public hosts stay reachable. Use it for a receiver on the same private network, e.g. a Compose service. An invalid value makes `webhook-create` fail and stops a server with the worker on from starting. |
| `AGENT_FS_WEBHOOK_ALLOW_PRIVATE` | _(env only)_ | `false` | `true` lets webhooks reach every private, loopback and link-local address and use plain `http://`. Only for networks where every reachable service is trusted. |
| `AGENT_FS_SECRETS_KEY` / `AGENT_FS_SECRETS_KEY_FILE` | _(env only)_ | `$AGENT_FS_HOME/.secrets-key` | Key (base64, 32 bytes; `openssl rand -base64 32`) or a file holding it, used to encrypt webhook signing secrets. Without either, the first `webhook-create` writes `$AGENT_FS_HOME/.secrets-key` (mode `0600`). Back it up with the database: losing it means rotating every webhook secret, and the server will not create a new key while webhooks exist. |
| `AGENT_FS_WEBHOOK_POLL_MS` / `AGENT_FS_WEBHOOK_RETRY_SCHEDULE_MS` / `AGENT_FS_WEBHOOK_AUTO_DISABLE_MS` | _(env only)_ | `2000` / `5s,5m,30m,2h,5h,10h,10h` / 5 days | Testing only. Worker poll interval, retry delays (comma-separated ms) and the failure window before a webhook is disabled. |

When both `AWS_*` and `S3_*` variants are set, the `AWS_*` variant takes precedence (Tigris injects `AWS_*` automatically).

### Upload size

Raw uploads default to 100 MiB. Set `AGENT_FS_MAX_UPLOAD_BYTES=209715200` on the
server to allow 200 MiB, then restart the daemon. A raw upload is buffered in
server memory, so keep the limit well under the machine's RAM. The HTTP server and embedded `writeRaw` use
this env-only setting; `/health` reports `maxUploadBytes` and the web UI fetches
it at runtime (50 MiB fallback for older/unreachable servers). No UI rebuild is
needed. JSON/MCP `write` remains capped at 10 MiB for indexing costs.

Files above the raw limit, up to 5 GiB, use presigned multipart uploads
(`upload-start`, `upload-part-url`, `upload-finish`, `upload-abort`; the CLI
`write --file` does this on its own above 100 MiB). Parts go straight from the
client to the bucket, so the bucket endpoint (`S3_PUBLIC_ENDPOINT` when set) must
be reachable from clients. Part URLs expire after 15 minutes. An upload that is
never finished or aborted keeps its parts in the bucket: add a lifecycle rule
that aborts incomplete multipart uploads after a day or so.

FUSE retains its separate **64 MiB encoded IPC frame** cap in both the daemon
and Rust helper. Protocol overhead means the usable file size is below 64 MiB;
raising the upload setting does not raise that cap. Use HTTP raw uploads for
larger files. Uploads are buffered in memory, so provision memory for the chosen
limit and concurrent uploads, and align any reverse-proxy request limits.


## Postgres instead of SQLite

SQLite is the default and needs no setup. Set `AGENT_FS_DATABASE_URL` on the server to keep everything that `agent-fs.db` holds in Postgres: files, versions, comments, webhooks and both search indexes. File contents stay in the storage backend (S3 or the local folder) either way.

```bash
AGENT_FS_DATABASE_URL=postgres://user:password@db.example.com:5432/agent_fs
```

The plain `DATABASE_URL` is not read, because on a shared machine it is often another program's database. The variable is for the server only. The CLI and MCP talk to the server over HTTP and need no change.

What the database needs:

- [pgvector](https://github.com/pgvector/pgvector) 0.8 or newer. The server runs `CREATE EXTENSION vector` on its first start. If its user may not, an administrator has to run it once.
- The UTF8 encoding.
- A direct connection, not a pooler in transaction mode. The server holds a session lock and up to 20 connections.

agent-fs is tested on Postgres 17 and 18. The first start creates the tables.

### Which one to pick

Stay on SQLite unless you have a reason to move: a single request is faster on it, because no statement crosses a process or a network. Pick Postgres when many agents write or run vector searches at the same time, or when you want managed backups and failover. `search` and an `fts` query of words joined by `OR` take about as long on both. Other `fts` queries are slower on Postgres when a large part of the files match, because it ranks every match. Put the database near the server: a read makes about 5 round trips and a write about 20. `bun run scripts/bench/engines.ts` measures both on your hardware ([scripts/bench/README.md](./scripts/bench/README.md#sqlite-against-postgres)).

### Move an existing database

`db copy` fills an empty Postgres database from the SQLite file. It opens the file read-only.

```bash
agent-fs daemon stop
AGENT_FS_DATABASE_URL=postgres://... agent-fs db copy   # --from <file> for another file
AGENT_FS_DATABASE_URL=postgres://... agent-fs daemon start
```

It reads every table back and prints its row count and checksum. If any table differs, it exits with an error and leaves the target empty.

- Stop the server first. `db copy` notices a daemon on the same machine, but not a server in another container.
- Start an older database file once with this release before you copy it, so that the server upgrades it.
- Keep the storage settings (`S3_*`, `AWS_*` or the local folder) as they are. The copy does not touch stored files.
- Keep `AGENT_FS_SECRETS_KEY` or `$AGENT_FS_HOME/.secrets-key`. Webhook secrets are encrypted with it, and a server without a persistent disk needs the variable.
- `AGENT_FS_DATABASE_URL` is not saved in the config file. Set it on every start, or the server uses SQLite again.
- To go back, unset `AGENT_FS_DATABASE_URL`. The SQLite file is as it was at the copy. Nothing copies later changes back. A file first written on Postgres stays in storage, so `ls` and `cat` still find it, with no history, comments or search entry.

### Upgrade the server

A new release upgrades the tables on its first start, before it opens its port. One release after 0.18.60 also rebuilds the vector index, once. That took 23 minutes for 215,000 chunks on our test machine, and 9 minutes with more memory for the build:

```sql
-- About 4 KB per chunk. Without it the build uses 256 MB.
ALTER DATABASE agent_fs SET maintenance_work_mem = '2GB';
```

The search index splits a file that has more than about 4,000 words or 250,000 characters, or that uses one word 256 times. Release 0.18.63 also stores the text of these files a second time, cut into parts, so that a search result no longer reads the whole file for its snippet. On our test machine that took 5 to 10 seconds, and 30 to 60 MB of disk, for every 100 million characters in such files.

- The server does not answer during the upgrade. Raise the start timeout of your health check, or the platform stops the server and the upgrade starts again from zero.
- An upgrade that stops halfway changes nothing: the old tables and indexes stay.

### What differs from SQLite

| | SQLite | Postgres |
|---|---|---|
| `fts` query syntax | FTS5 | The same operators, matches and error messages. `NEAR(a b, n)` ignores the distance and matches both words anywhere in the file |
| `fts` order | bm25 | Close to bm25. In a test on 45,000 documents, about 90% of the first ten results of an `OR` query were the same. A query with a prefix (`word*`) can order its results differently |
| `search`, `vec-search` | HNSW from 10,000 chunks in a drive, else exact | HNSW when the drive has enough chunks to make it cheaper, else exact. In the same test, both graphs found more than 99% of the exact first ten |
| `grep` | Reads one file at a time | Loads the text of all files under the path first |
| Paths | Any length | Up to about 2,600 bytes |
| NUL characters in text | Kept | Stored as U+FFFD in the search index. The file itself keeps them |

`AGENT_FS_VECTOR_INDEX` has no effect on Postgres.

### One server per database

One API server can use a Postgres database at a time. A second one waits up to 60 seconds for the first to stop, then exits with an error. A deploy that starts the new server before it stops the old one therefore works, with the new one answering once the old one is gone.

These are still in the memory of one process and block a second replica: the locks that order writes to a path, the recovery of storage writes that a crash cut off, live events and presence, the embedding queue, the glob cache, and the counters for rate limits and share passwords.

## Back up

A full backup is three things:

1. **The database.** SQLite: `sqlite3 ~/.agent-fs/agent-fs.db ".backup agent-fs-backup.db"`. Postgres: `pg_dump -Fc -f agent-fs.dump "$AGENT_FS_DATABASE_URL"`. Both work while the server runs.
2. **The file contents.** Your bucket, or the local storage folder. `revert` and historical `diff` need the old object versions too.
3. **The webhook secrets key.** `AGENT_FS_SECRETS_KEY` or `$AGENT_FS_HOME/.secrets-key`, if you use webhooks.

Copy the database and the files with the server stopped when they must match exactly.

To restore Postgres, load the dump into an empty database and point the server at it:

```bash
pg_restore --no-owner -d postgres://user:password@db.example.com:5432/agent_fs_restored agent-fs.dump
```

The role that restores must be able to create the `vector` extension.

## LiteFS Upgrade Path

For users who need SQLite replication across multiple Fly.io instances, a reference `litefs.yml` configuration is included in the repository root. LiteFS is **not active by default** — the standard deployment uses a single-node volume mount.

To enable LiteFS, you would need to switch the Dockerfile base image to include the LiteFS binary and update the `CMD` to run via `litefs mount`. See `litefs.yml` for the static lease (single-node) and commented-out Consul (multi-node) configurations.

Set `AGENT_FS_WEBHOOK_WORKER` only on the primary. agent-fs does not detect the LiteFS primary, and a worker on a replica cannot write delivery results.

Share-link rate limits and the wrong-password lockout of password share links are counted in each process's memory. On several nodes each node counts on its own, so a guesser gets that many more tries, and a restart resets the counters.
