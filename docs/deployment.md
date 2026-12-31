# Deployment Guide

Four deployment scenarios, from simplest to most complex. New to agent-fs? Start with [Getting started](./getting-started.md).

## 1. Single Developer, Local

Everything runs on your machine. SQLite for metadata, MinIO (Docker) for file storage.

### Prerequisites

- [Bun](https://bun.sh) 1.4.0 or newer
- [Docker](https://docker.com) (for MinIO). Without Docker, use `agent-fs onboard --filesystem`

### Setup

```bash
# Install agent-fs
bun add -g @desplega.ai/agent-fs

# Initialize (starts MinIO container, creates DB, registers local user)
agent-fs init --local

# Start the server. init does not start it
agent-fs daemon start

# Verify
agent-fs config validate
agent-fs write /hello.md --content "Hello from agent-fs"
agent-fs cat /hello.md
```

This creates `~/.agent-fs/` with:
- `agent-fs.db` — SQLite database (metadata, FTS5 index, embeddings)
- `config.json` — S3 endpoint, credentials, embedding settings
- `agent-fs.pid` / `agent-fs.log` — daemon PID and logs (when running as daemon)

### Running as a daemon

```bash
agent-fs daemon start   # Start background daemon
agent-fs daemon status  # Check if running
agent-fs daemon stop    # Stop daemon
```

The daemon serves both the HTTP REST API and the MCP endpoint on `127.0.0.1:7433`. The CLI and the `agent-fs mcp` proxy both need a running server.

## 2. Single Developer, Remote S3

Use Cloudflare R2, AWS S3, Tigris, or any S3-compatible storage instead of local MinIO.

agent-fs talks to every remote store through its S3 client (AWS SDK v3), so a store works only if it offers an S3-compatible API. The local filesystem backend (`agent-fs onboard --filesystem`) is the one exception: it stores files through the [files-sdk](https://github.com/haydenbleasel/files-sdk) `fs` adapter. agent-fs does not use files-sdk's other provider adapters, so stores with only a native API, such as Convex File Storage, are not supported.

### Setup

```bash
agent-fs onboard --s3-endpoint "https://<s3-host>" --s3-bucket "agent-fs" \
  --s3-access-key "<your-access-key>" --s3-secret-key "<your-secret-key>"

# Or change an existing install
agent-fs config set s3.provider s3
agent-fs config set s3.endpoint "https://<account-id>.r2.cloudflarestorage.com"
agent-fs config set s3.bucket "agent-fs"
agent-fs config set s3.accessKeyId "<your-access-key>"
agent-fs config set s3.secretAccessKey "<your-secret-key>"
agent-fs config set s3.region "auto"

# Restart to apply
agent-fs daemon stop
agent-fs daemon start
```

The bucket must already exist: agent-fs does not create it. An install made with `onboard --filesystem` needs the `s3.provider` line, or files keep going to local disk. Files already stored there are not copied to the bucket.

### AWS without a key pair

With no key pair, agent-fs takes credentials from the AWS SDK's default chain: an IAM role through EKS Pod Identity, IRSA, ECS or EC2, an SSO profile, or temporary credentials in `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`. When `AWS_SESSION_TOKEN` is set with `AWS_ACCESS_KEY_ID`, agent-fs drops saved and `S3_*` keys and leaves the credentials to that chain, which reads those variables first unless `AWS_PROFILE` is set. The SDK renews role and SSO credentials before they expire. Set up a fresh install without the key flags:

```bash
agent-fs onboard --s3-endpoint "https://s3.<region>.amazonaws.com" --s3-bucket "<bucket>" --s3-region "<region>"
```

Otherwise a key pair wins over the chain: saved keys (`agent-fs init --local` saves the local MinIO's), or `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`, or `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` without `AWS_SESSION_TOKEN`, in the environment the server or daemon was started from. Clear both saved keys, unset those variables, and restart the daemon or server, which read both at start:

```bash
agent-fs config set s3.accessKeyId ""
agent-fs config set s3.secretAccessKey ""
agent-fs daemon stop
agent-fs daemon start
```

`agent-fs config validate` then reports the S3 config with "(AWS default credentials)". When the chain gets no credentials, for instance because STS refuses the role, or only expired ones, storage calls fail with `STORAGE_UNAVAILABLE` (503), `/ready` answers 503 and `config validate` shows the reason. A presigned URL stops working when the temporary credentials that signed it expire, so `signed-url` and upload part URLs can live shorter than asked; their `expiresIn` and `expiresAt` give the real lifetime when the credentials carry an expiry. Role, SSO and web identity credentials do, and so does `credential_process` output with an `Expiration`. Temporary keys in `AWS_*` variables do only with `AWS_CREDENTIAL_EXPIRATION` set, and session keys saved in a profile never do. Credentials with less than 5 minutes left are renewed before signing.

### S3 Provider Notes

| Provider | `endpoint` | `region` |
|----------|-----------|----------|
| **MinIO** (local) | `http://localhost:9000` | `us-east-1` |
| **Cloudflare R2** | `https://<account>.r2.cloudflarestorage.com` | `auto` |
| **AWS S3** | `https://s3.<region>.amazonaws.com` | your region |
| **DigitalOcean Spaces** | `https://<region>.digitaloceanspaces.com` | your region |
| **Tigris** | `https://t3.storage.dev` | `auto` |
| **Bunny Storage** (S3 API, preview) | `https://<region>-s3.storage.bunnycdn.com` | your region code (e.g. `de`) |

agent-fs always uses path-style URLs (`<endpoint>/<bucket>/<key>`). There is no setting for it.

These rows come from each provider's S3 documentation: [Tigris](https://www.tigrisdata.com/docs/sdks/s3/aws-js-sdk/), [Bunny Storage](https://bunny.net/docs/storage/s3). Bunny Storage enables its S3 API only on a new storage zone and does not support object versioning, so there `revert` returns `UNSUPPORTED_OPERATION` and `diff` falls back to the stored change summary. Tigris is the default storage for the [Fly.io deploy](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md).

### S3 Versioning

Enable S3 versioning on your bucket for full `diff` and `revert` support. Without versioning, `revert` fails with `UNSUPPORTED_OPERATION` and `diff` returns the stored change summary instead of comparing content. With `S3_ENABLE_VERSIONING=true`, the server turns versioning on at start.

```bash
# AWS
aws s3api put-bucket-versioning --bucket agent-fs --versioning-configuration Status=Enabled

# MinIO
mc version enable myminio/agent-fs
```

## 3. Team, Shared Server

Deploy the HTTP server so multiple developers or agents can share the same filesystem.

### Setup

```bash
# On the server
agent-fs init --local
SERVER_HOST=0.0.0.0 SERVER_PORT=7433 agent-fs server
```

> **Important**: The default bind address is `127.0.0.1` (localhost only). Set `SERVER_HOST=0.0.0.0` to accept external connections. `agent-fs server` takes no flags.

Containers, Fly.io, images and every server variable: [DEPLOYMENT.md](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md).

### Register users

```bash
# Each team member gets their own identity
curl -X POST http://your-server:7433/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email": "alice@example.com"}'
# Returns: { "apiKey": "...", "userId": "...", "orgId": "...", "driveId": "..." }
```

### Client configuration

Each team member configures their CLI or MCP client:

```bash
agent-fs config set apiUrl "http://your-server:7433"
agent-fs config set apiKey "<their-api-key>"
```

Or via environment variables:

```bash
export AGENT_FS_API_URL="http://your-server:7433"
export AGENT_FS_API_KEY="<their-api-key>"
```

### RBAC

Users have roles per-organization and per-drive:

| Role | Permissions |
|------|-------------|
| `viewer` | Read files, search, list |
| `editor` | Read + write, edit, delete files |
| `admin` | Full access + manage users, drives, orgs |

Key rules:

- **Drive membership is explicit.** A drive is only visible and usable for users with a drive membership row. New drives grant the creator admin membership automatically; invite other users per drive (or rely on org-invite's default-drive grant).
- **Member management is admin-only.** Inviting, listing, updating, and removing org members requires org `admin`. Managing drive members requires drive `admin` or admin of the owning org. Creating drives in an org requires org `admin`.
- **Drive member listing is viewer-level.** Every drive member can list drive member emails and display names with `drive-members`. Roles stay admin-only.
- **Write paths all enforce editor-or-better** — the JSON ops route, the binary `PUT /raw` route, and FUSE mounts share the same check. Viewers can read everywhere they're a member but cannot write through any surface.
- **Org/drive IDs are bound.** A request that addresses a drive under the wrong org — or any org/drive the caller has no membership in — returns `404`, indistinguishable from a nonexistent ID.

## 4. Multi-Agent, Hosted

Deploy agent-fs as shared infrastructure for autonomous agents.

### Architecture

```
Agent A (Claude Code) ──┐
Agent B (Cursor)     ───┤──→ agent-fs server ──→ SQLite or Postgres + S3
Agent C (custom)     ───┘        :7433
```

### Setup

1. Deploy server with remote S3 (see scenario 2 for S3 config)
2. Register each agent as a user with its own API key
3. Create shared drives and assign access via RBAC
4. Configure each agent's MCP client with its API key

```bash
# Register agents
curl -X POST http://agent-fs:7433/auth/register -H "Content-Type: application/json" -d '{"email": "agent-a@agents.local"}'
curl -X POST http://agent-fs:7433/auth/register -H "Content-Type: application/json" -d '{"email": "agent-b@agents.local"}'
```

The server keeps its metadata and search index in SQLite. Postgres is also supported, for managed backups or for many agents that write at the same time: set `AGENT_FS_DATABASE_URL`. [Move from SQLite to Postgres](./postgres.md) is the guide for a server that already has data, and [Postgres instead of SQLite](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#postgres-instead-of-sqlite) has the differences, upgrades and backup.

Each agent gets its own identity, so file operations are attributed to the agent that performed them. Use `log` to see who wrote what.

### Multi-tenant isolation model

When mutually distrustful users or agents share one server, understand what the boundary is — and is not:

- **Isolation is enforced at the application layer** by RBAC: every HTTP, MCP, raw, and FUSE operation proves the caller has an explicit role on the target org/drive before touching data. Cross-tenant org/drive/comment IDs resolve to `404`, so tenants can't probe each other's resources.
- **Storage is a single shared S3 bucket**, namespaced by `<orgId>/drives/<driveId>/...` key prefixes. There is no per-tenant bucket, credential, or encryption key — anyone holding the *server's* S3 credentials (or access to the server's database) can read all tenants' data. Tenant isolation holds only as long as the server host and its credentials are trusted.
- **Signed URLs are an intentional escape hatch.** Generation is RBAC-checked (viewer-or-better on the drive), but the resulting presigned S3 URL is an unauthenticated bearer secret until it expires. A tenant who shares a signed URL is sharing read access to that file with anyone who has the URL.

If you need isolation that survives a server-credential leak, run separate agent-fs instances (or buckets) per tenant.

## Embedding Providers

Semantic search requires an embedding provider. Configure via environment variable or `config.json`.

| Provider | Env Variable | Cost | Notes |
|----------|-------------|------|-------|
| **OpenAI** | `OPENAI_API_KEY` | ~$0.02/1M tokens | Best quality, requires API key |
| **Google Gemini** | `GEMINI_API_KEY` | Free tier available | Good quality, generous free tier |
| **OpenRouter** | `EMBEDDING_PROVIDER=openrouter` + `OPENROUTER_API_KEY` | Depends on model | Defaults to `openai/text-embedding-3-small`; requires 768-dimensional text embeddings. |
| **Cheaper Inference** | `EMBEDDING_PROVIDER=cheaperinference` + `CHEAPER_INFERENCE_API_KEY` | Depends on model | OpenAI-compatible gateway. Defaults to `text-embedding-3-small`; requires 768-dimensional text embeddings. |
| **TrustedRouter** | `EMBEDDING_PROVIDER=trustedrouter` + `TRUSTEDROUTER_API_KEY` | Depends on model | OpenAI-compatible router. Defaults to `openai/text-embedding-3-small`; requires 768-dimensional text embeddings. |
| **MartLLM** | `EMBEDDING_PROVIDER=martllm` + `MARTLLM_API_KEY` | Depends on model | OpenAI-compatible model marketplace. Defaults to `openai/text-embedding-3-small`; requires 768-dimensional text embeddings. |
| **Local** | None | Free | Runs nomic-embed-text-v1.5 on llama.cpp or EmbeddingGemma 2 on transformers.js. Requires a model download. |

Priority: an explicit `EMBEDDING_PROVIDER` (`local`, `openai`, `gemini`, `openrouter`, `cheaperinference`, `trustedrouter`, or `martllm`) > `OPENAI_API_KEY` > `GEMINI_API_KEY` > `config.json` > none (semantic search disabled). An explicit hosted provider takes its key from `EMBEDDING_API_KEY` or `config.json` first, then from its own API key variable. `OPENROUTER_API_KEY` alone does not select a provider; select OpenRouter through `EMBEDDING_PROVIDER` or `config.json`. The same applies to `CHEAPER_INFERENCE_API_KEY`, `TRUSTEDROUTER_API_KEY` and `MARTLLM_API_KEY`.

When `EMBEDDING_PROVIDER` names another provider than config.json, agent-fs does not use the model and API key from config.json. `EMBEDDING_MODEL` and `EMBEDDING_API_KEY` still apply.

### OpenRouter

Set these variables on the agent-fs server (or local daemon):

```bash
EMBEDDING_PROVIDER=openrouter
EMBEDDING_MODEL=openai/text-embedding-3-small
EMBEDDING_API_KEY=<your-openrouter-key>
```

`OPENROUTER_API_KEY` is also accepted when no embedding-specific key is configured.
The provider uses `https://openrouter.ai/api/v1/embeddings` and requests float vectors with 768 dimensions.
`EMBEDDING_MODEL` defaults to `openai/text-embedding-3-small`. Other text embedding models must support 768-dimensional output; incompatible responses fail validation.
Restart after changing the provider or model. The existing background migration regenerates stored embeddings after a successful warmup. It may incur API charges; search can mix old and new vectors until the migration finishes.

With Agent Swarm's Compose deployment, use `AGENT_FS_EMBEDDING_PROVIDER`, `AGENT_FS_EMBEDDING_MODEL`, and `AGENT_FS_EMBEDDING_API_KEY` instead. These configure the agent-fs container, independently of Swarm's memory embeddings. The agent-fs image must include OpenRouter support.

For CLI onboarding, use `agent-fs onboard --embeddings openrouter --openrouter-key <key>`. Configure a different model afterward with `agent-fs config set embedding.model <model>`.

The opt-in live test makes billable requests using `OPENROUTER_API_KEY`:

```bash
AGENT_FS_TEST_OPENROUTER=1 bun test packages/core/src/__manual_tests__/openrouter.test.ts
```

### Cheaper Inference

[Cheaper Inference](https://cheaperinference.com) is an OpenAI-compatible LLM gateway.
Set these variables on the agent-fs server (or local daemon):

```bash
EMBEDDING_PROVIDER=cheaperinference
EMBEDDING_MODEL=text-embedding-3-small
EMBEDDING_API_KEY=<your-cheaper-inference-key>
```

`CHEAPER_INFERENCE_API_KEY` is also accepted when no embedding-specific key is configured.
The provider uses `https://api.cheaperinference.com/v1/embeddings` and requests float vectors with 768 dimensions.
`EMBEDDING_MODEL` defaults to `text-embedding-3-small`. Other text embedding models must support 768-dimensional output; incompatible responses fail validation.
Restart after changing the provider or model. The existing background migration regenerates stored embeddings after a successful warmup. It may incur API charges; search can mix old and new vectors until the migration finishes.

With Agent Swarm's Compose deployment, use `AGENT_FS_EMBEDDING_PROVIDER`, `AGENT_FS_EMBEDDING_MODEL`, and `AGENT_FS_EMBEDDING_API_KEY` instead. The agent-fs image must include Cheaper Inference support.

For CLI onboarding, use `agent-fs onboard --embeddings cheaperinference --cheaperinference-key <key>`. Configure a different model afterward with `agent-fs config set embedding.model <model>`.

The opt-in live test makes billable requests using `CHEAPER_INFERENCE_API_KEY`:

```bash
AGENT_FS_TEST_CHEAPER_INFERENCE=1 bun test packages/core/src/__manual_tests__/cheaperinference.test.ts
```

### TrustedRouter

[TrustedRouter](https://trustedrouter.com?utm_source=agent-fs) is an OpenAI-compatible LLM router. Create a key in the [console](https://trustedrouter.com/console/api-keys?utm_source=agent-fs).
Set these variables on the agent-fs server (or local daemon):

```bash
EMBEDDING_PROVIDER=trustedrouter
EMBEDDING_MODEL=openai/text-embedding-3-small
EMBEDDING_API_KEY=<your-trustedrouter-key>
```

`TRUSTEDROUTER_API_KEY` is also accepted when no embedding-specific key is configured.
The provider uses `https://api.trustedrouter.com/v1/embeddings` and requests float vectors with 768 dimensions. Requests carry an `X-Title: agent-fs` header that names the calling app.
`EMBEDDING_MODEL` defaults to `openai/text-embedding-3-small`. You can set any other text embedding model from the [public model list](https://api.trustedrouter.com/v1/models), but it must support 768-dimensional output; incompatible responses fail validation.
Restart after changing the provider or model. The existing background migration regenerates stored embeddings after a successful warmup. It may incur API charges; search can mix old and new vectors until the migration finishes.

With Agent Swarm's Compose deployment, use `AGENT_FS_EMBEDDING_PROVIDER`, `AGENT_FS_EMBEDDING_MODEL`, and `AGENT_FS_EMBEDDING_API_KEY` instead. The agent-fs image must include TrustedRouter support.

For CLI onboarding, use `agent-fs onboard --embeddings trustedrouter --trustedrouter-key <key>`. Configure a different model afterward with `agent-fs config set embedding.model <model>`.

The opt-in live test makes billable requests using `TRUSTEDROUTER_API_KEY`:

```bash
AGENT_FS_TEST_TRUSTEDROUTER=1 bun test packages/core/src/__manual_tests__/trustedrouter.test.ts
```

### MartLLM

[MartLLM](https://martllm.com) is an OpenAI-compatible marketplace of third-party model sellers. Create a key in the [dashboard](https://martllm.com/dashboard/keys).
Set these variables on the agent-fs server (or local daemon):

```bash
EMBEDDING_PROVIDER=martllm
EMBEDDING_MODEL=openai/text-embedding-3-small
EMBEDDING_API_KEY=<your-martllm-key>
```

`MARTLLM_API_KEY` is also accepted when no embedding-specific key is configured.
The provider uses `https://api.martllm.com/v1/embeddings` and requests float vectors with 768 dimensions.
`EMBEDDING_MODEL` defaults to `openai/text-embedding-3-small`. You can set any other text embedding model from the [public model list](https://api.martllm.com/v1/models?type=embedding), but it must support 768-dimensional output; incompatible responses fail validation. Calls are charged to the account's prepaid balance.
Restart after changing the provider or model. The existing background migration regenerates stored embeddings after a successful warmup. It may incur API charges; search can mix old and new vectors until the migration finishes.

With Agent Swarm's Compose deployment, use `AGENT_FS_EMBEDDING_PROVIDER`, `AGENT_FS_EMBEDDING_MODEL`, and `AGENT_FS_EMBEDDING_API_KEY` instead. The agent-fs image must include MartLLM support.

For CLI onboarding, use `agent-fs onboard --embeddings martllm --martllm-key <key>`. Configure a different model afterward with `agent-fs config set embedding.model <model>`.

The opt-in live test makes billable requests using `MARTLLM_API_KEY`:

```bash
AGENT_FS_TEST_MARTLLM=1 bun test packages/core/src/__manual_tests__/martllm.test.ts
```

### Text embedding size cap

| Environment variable | Default | Description |
|----------------------|---------|-------------|
| `AGENT_FS_EMBEDDING_MAX_BYTES` | No cap | Positive integer limit for text embeddings, in UTF-8 bytes after base64 stripping (except PDF text). Unset or invalid means no cap. Restart after changes. |
| `AGENT_FS_EMBEDDING_EXCLUDE_DRIVES` | No exclusion | Comma-separated drive IDs. The parser trims IDs and ignores empty entries. Excluded drives keep FTS and lose text and image vectors. Text reports `skipped`. Restart after changes. |

The cap measures text after base64 stripping.
PDF text keeps base64 to preserve page offsets.
Text over the cap keeps its full-text search index.
The indexer deletes its text chunks and vectors and reports `embeddingStatus: "skipped"`.
Image and PDF-page embeddings stay unchanged.
At boot, a changed cap queues skipped files and indexed files larger than the new cap.
This check uses original FTS bytes and can queue extra files that contain base64.
`reindex` skips files with `skipped` status, as it skips files with `indexed` status.
`stat`, CLI, MCP, and the live file metadata show `skipped`.

### Configuring in config.json

```json
{
  "embedding": {
    "provider": "openai",
    "model": "text-embedding-3-small",
    "apiKey": "sk-..."
  }
}
```

## Configuration Reference

The config file lives at `~/.agent-fs/config.json` (or `$AGENT_FS_HOME/config.json`).

```json
{
  "s3": {
    "endpoint": "http://localhost:9000",
    "bucket": "agentfs",
    "region": "us-east-1",
    "accessKeyId": "minioadmin",
    "secretAccessKey": "minioadmin"
  },
  "embedding": {
    "provider": "openai",
    "model": "text-embedding-3-small",
    "apiKey": "sk-..."
  },
  "server": {
    "host": "127.0.0.1",
    "port": 7433
  }
}
```

`agent-fs config set <key> <value>` writes one key, with the dot names below. A value that parses as JSON is stored as that type, so `config set server.cors.origins '["https://app.example.com"]'` works. `config set` does not check the key name. A key under a section that the defaults do not have (`server.shareRateLimit`, `server.siteRateLimit`, `server.presenceRateLimit`, `server.registerRateLimit`) needs the whole object, for example `config set server.shareRateLimit '{"requestsPerMinute":300}'`.

| Key | Default | Meaning |
|-----|---------|---------|
| `s3.provider` | `minio` | `local` stores files on disk. Any other value uses the S3 API |
| `s3.root` | `<home>/storage` | Folder for the `local` provider |
| `s3.endpoint`, `s3.bucket`, `s3.region` | `http://localhost:9000`, `agentfs`, `us-east-1` | S3 location |
| `s3.publicEndpoint` | `s3.endpoint` | Endpoint that clients reach, used in presigned URLs |
| `s3.accessKeyId`, `s3.secretAccessKey` | empty | Empty uses the AWS default credential chain |
| `embedding.provider`, `embedding.model`, `embedding.apiKey` | `local`, empty, empty | See [Embedding Providers](#embedding-providers) |
| `server.host`, `server.port` | `127.0.0.1`, `7433` | Where the server listens |
| `server.publicUrl` | from the request | Public address for share links |
| `server.cors.origins` | `["*"]` | Allowed browser origins |
| `server.rateLimit.requestsPerMinute` | `3000` | Per API key. `0` turns it off |
| `server.presenceRateLimit.requestsPerMinute`, `server.shareRateLimit.requestsPerMinute`, `server.siteRateLimit.requestsPerMinute`, `server.registerRateLimit.requestsPerMinute` | `1200`, `120`, `600`, `120` | Limits for single route groups |
| `auth.apiKey` | empty | Key that `onboard` and `auth register` save for the CLI |
| `apiUrl`, `apiKey`, `apiHeaders` | unset | Remote server the CLI and `agent-fs mcp` talk to. `apiKey` wins over `auth.apiKey`. An empty `apiUrl` is not "unset": remove the line |
| `defaultOrg`, `defaultDrive` | unset | Saved by `org switch` and `drive switch` |
| `appUrl` | unset | Web app address for `appUrl` fields and links |

Environment variables win over this file, except `AGENT_FS_DEFAULT_ORG_ID` and `AGENT_FS_DEFAULT_DRIVE_ID`, which apply only when `defaultOrg` and `defaultDrive` are unset. The full list is in [DEPLOYMENT.md](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#environment-variables-reference).

## Upgrading

### Automatic file path normalization

Versions up to 0.15.x could store a path without its leading slash. For example, `notes.md` and `/notes.md` could exist as two different files. The server now changes every path to the `/` form before it uses it. When the daemon starts, it also rewrites the old bare paths in the database. You do not have to do anything.

What the daemon does at startup, before it accepts requests:

- It finds paths without a leading `/` in files, versions, comments, shares, search chunks, and full-text rows.
- It renames each bare path to its `/` form.
- If both forms have history, it merges them into one file. It orders the versions by time and numbers them again. The comments move to the merged file.
- It keeps the search rows of the newest form. A text file without search rows goes back to `pending`, so the indexer builds them again.
- It skips a path that has no safe `/` form (a trailing `/` or a `//`). It logs the count and up to 10 examples.

All changes occur in one transaction. On a 1 GB database with about 1,800 bare paths, it took about 4 seconds on a laptop SSD. A slower disk takes longer. The server does not answer `/health` until the migration ends, so give your health check a grace period. After the first run, the check at each start takes milliseconds.

When there is nothing to change, the daemon logs nothing. When it changes data, it logs one line:

```
file path migration: 62 renamed, 24 merged, 180 versions renumbered, 3 comments remapped, 0 skipped
```

Before you upgrade:

- Make a backup of `agent-fs.db`. For example: `sqlite3 ~/.agent-fs/agent-fs.db ".backup agent-fs-backup.db"`.
- To see how many rows have a bare path, run this read-only query:

  ```bash
  sqlite3 ~/.agent-fs/agent-fs.db "SELECT
    (SELECT COUNT(*) FROM files WHERE path NOT LIKE '/%') AS files,
    (SELECT COUNT(*) FROM file_versions WHERE path NOT LIKE '/%') AS versions,
    (SELECT COUNT(*) FROM comments WHERE path NOT LIKE '/%') AS comments"
  ```

  If all three counts are `0`, the migration has almost certainly nothing to do.

If the migration fails, the transaction rolls back and the daemon logs `file path migration failed (will retry on next start)`. The daemon then starts normally. Files that are only in the bare form stay hidden until a start completes the migration. The daemon tries again at each start.

If you go back to an older version, it reads the migrated data correctly. If the older version writes new bare paths, the next start of a new version migrates them.

Only the server runs this migration: the local daemon, or the server process in a hosted deployment. `agent-fs init` and the other CLI commands do not change existing paths.

## Troubleshooting

### "SQLITE_ERROR: no such module: fts5"

On macOS, Apple's bundled SQLite doesn't support extensions. Install via Homebrew:

```bash
brew install sqlite
```

Bun will use the Homebrew version automatically.

### MinIO container won't start

Check if port 9000 is already in use:

```bash
lsof -i :9000
```

The MinIO container is named `agent-fs-minio`. Check its status:

```bash
docker ps -a --filter name=agent-fs-minio
docker logs agent-fs-minio
```

### Daemon won't start

Check for stale PID file:

```bash
cat ~/.agent-fs/agent-fs.pid
kill -0 $(cat ~/.agent-fs/agent-fs.pid) 2>/dev/null && echo "running" || echo "stale"
```

If stale, remove the PID file and restart:

```bash
rm ~/.agent-fs/agent-fs.pid
agent-fs daemon start
```
