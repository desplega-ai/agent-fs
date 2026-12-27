<p align="center">
  <a href="https://github.com/desplega-ai/agent-fs/stargazers"><img src="https://img.shields.io/github/stars/desplega-ai/agent-fs?style=flat-square&color=yellow" alt="GitHub Stars"></a>
  <a href="https://github.com/desplega-ai/agent-fs/blob/main/LICENSE"><img src="https://img.shields.io/github/license/desplega-ai/agent-fs?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/desplega-ai/agent-fs/pulls"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat-square" alt="PRs Welcome"></a>
  <a href="https://discord.gg/KZgfyyDVZa"><img src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord"></a>
</p>

<p align="center">
  <b>A persistent, searchable filesystem for AI agents.</b><br/>
  <sub>Built by <a href="https://desplega.sh">desplega.sh</a> — by builders, for builders.</sub>
</p>

---

Agent FS gives AI agents a structured filesystem with built-in semantic search, versioning, and identity management. It runs as a CLI and an HTTP server with integrated MCP support — so any AI coding assistant can use it as a long-term memory and file store.

agent-fs was built to power the shared filesystem in [agent-swarm](https://github.com/desplega-ai/agent-swarm) — a multi-agent coordination framework. While it was designed for swarm agents to share files, search content, and collaborate, it works as a standalone filesystem for any AI agent.

## Key Features

- **Semantic search**: Index and search files using vector embeddings (OpenAI, Google GenAI, OpenRouter, Cheaper Inference, TrustedRouter, or local). Local runs nomic-embed-text-v1.5 on llama.cpp or EmbeddingGemma 2 on transformers.js.
- **SQL queries**: Run sandboxed DuckDB SQL over stored documents (CSV, TSV, Parquet, Excel, JSON, NDJSON, SQLite, DuckDB). See [docs/sql.md](./docs/sql.md)
- **Structured storage**: File operations with metadata and versioning, on SQLite or [Postgres](./DEPLOYMENT.md#postgres-instead-of-sqlite)
- **Local disk or S3 storage**: The server keeps your files on its own disk, or in S3 storage such as AWS S3, Cloudflare R2 or MinIO
- **Accounts and roles**: Each agent or person can have an account, API keys and a role on each drive. The history shows who changed a file
- **MCP integration**: Expose filesystem operations as MCP tools for Claude Code, Codex, and other assistants
- **HTTP API**: RESTful server powered by Hono for programmatic access
- **CLI**: Single binary (`agent-fs`) for local use and scripting

## Quick Start

### Install

Requires [Bun](https://bun.sh) >= 1.4.0. To run a server on a Mac, also install SQLite from [Homebrew](https://brew.sh): `brew install sqlite`.

```bash
bun add -g @desplega.ai/agent-fs
```

Or build from source:

```bash
git clone https://github.com/desplega-ai/agent-fs.git
cd agent-fs
bun install
bun run install-local
```

### Usage

```bash
# Set up storage on the local disk and a first user, with no Docker and no S3
# Not on a machine that already uses agent-fs: this replaces its storage settings and can delete saved keys
agent-fs onboard --filesystem -y

# Start the server. The CLI talks to it. Without EMBEDDING_PROVIDER, a set OPENAI_API_KEY
# or GEMINI_API_KEY makes it send the text of your files to OpenAI or Google
EMBEDDING_PROVIDER=local agent-fs daemon start

echo "# Hello" | agent-fs write notes/hello.md
agent-fs cat notes/hello.md
agent-fs search hello
```

[Getting started](./docs/getting-started.md) covers S3, a remote server and MCP. `agent-fs --help` lists the commands, and `agent-fs docs` prints the [full reference](./skills/agent-fs/SKILL.md).

### Name what makes a change

Set `AGENT_FS_SOURCE` (1 to 200 printable ASCII characters) to tell `file.changed` webhooks which job or task writes through the CLI or `agent-fs mcp`, for example `AGENT_FS_SOURCE=task:1234`. See [webhooks](docs/webhooks.md#filechanged-payload).

### Join a distributed trace

Set `TRACEPARENT` (and `TRACESTATE`) to a [W3C trace context](https://www.w3.org/TR/trace-context/). The CLI and `agent-fs mcp` send it with every API request, so a server with OpenTelemetry on adds its spans to your trace. See [observability](docs/observability.md).

### Extra API request headers

Set `AGENT_FS_API_HEADERS` to a JSON object of HTTP header names and string values when the API needs additional credentials or other headers.

```bash
AGENT_FS_API_URL=https://example.com \
AGENT_FS_API_HEADERS='{"X-Example-Header":"example-value"}' \
agent-fs auth whoami
```

For credentials, load the environment variable from your secret store or add an `apiHeaders` object to `~/.agent-fs/config.json`. Use a private config file to keep values out of shell history. Config commands hide the stored values.

A nonblank environment value replaces the saved map. A blank value uses the saved map. Use `{}` to turn off saved headers for a command.

The CLI refuses `Authorization`, `Content-Type`, `Accept`, `Range`, the conditional headers `If-Match`, `If-None-Match`, `If-Range`, `If-Modified-Since` and `If-Unmodified-Since`, `X-Agent-FS-*`, and transport headers such as `Host`, regardless of letter case. Set the bearer key with `AGENT_FS_API_KEY`.

The CLI sends extra headers on JSON API calls, event streams, and raw file transfers. It stops at redirects and reports API errors with safe details. `agent-fs mcp` sends them too: see [MCP setup](docs/mcp-setup.md#environment-variables).

A macOS LaunchAgent installed by `mount --install` carries the environment value in its private plist. Linux `mount --remote` refuses extra headers. Use `mount --serve-only` to run an NFS server that uses the headers.

## Architecture

Agent FS is a Bun monorepo:

| Package | Description |
|---------|-------------|
| `@desplega.ai/agent-fs-core` | Core library: storage engine, semantic search, identity, storage adapters |
| `@desplega.ai/agent-fs` | CLI binary (`agent-fs`) |
| `@desplega.ai/agent-fs-mcp` | MCP stdio proxy + tool registration for the HTTP server |
| `@desplega.ai/agent-fs-server` | HTTP server: RESTful API powered by Hono |
| `@desplega.ai/agent-fs-storage`, `-storage-sqlite`, `-storage-postgres` | Database layer: the shared schema and transactions, and one package per engine |
| `@desplega.ai/agent-fs-just-bash` | [just-bash](./packages/just-bash/README.md) filesystem adapter |

## Mount as a folder

Mount agent-fs as a local folder on Linux (FUSE, all drives) or macOS (NFS, one drive). See [MOUNTING.md](./MOUNTING.md) for an overview.

### Linux (FUSE)

agent-fs can expose your drives as a Linux FUSE filesystem so agents can use plain shell verbs (`cat`, `grep`, `mv`, `rm`) against agent-fs content.

```bash
# Linux only — the FUSE helper sub-package auto-installs via optionalDependencies.
# Use Bun's installer; stock Ubuntu/Debian Node (18.x) chokes on a dep's
# postinstall and aborts the global install.
# As root, after the Quick Start above. For another user, see docs/fuse-mount.md
apt-get install -y fuse3
bun install -g @desplega.ai/agent-fs
EMBEDDING_PROVIDER=local agent-fs daemon start
mkdir -p /mnt/agent-fs
agent-fs mount /mnt/agent-fs
```

**Requirements**

- Linux x86_64 or aarch64. Windows is not supported. macOS uses the NFS mount below.
- `/dev/fuse` must be accessible. In Docker, run with `--cap-add SYS_ADMIN --device /dev/fuse`.
- Some sandboxes do not allow a FUSE mount. [Containers and sandboxes](./docs/fuse-compat.md) says where it works. Where it does not, use the CLI, MCP or the HTTP API.

**Local-dev escape hatch (`AGENT_FS_FUSE_BIN`)**

If you're building the helper from source on Linux, point the CLI at your local binary:

```bash
# In the root of the repository
cargo build --release
export AGENT_FS_FUSE_BIN="$PWD/target/release/agent-fs-fuse"
mkdir -p /tmp/m
agent-fs mount /tmp/m
```

`AGENT_FS_FUSE_BIN` takes precedence over the auto-resolved sub-package binary.

**Remote mount (`--remote`)**

When your agents run inside a sandbox that can't host a local daemon (Sprite, E2B, ephemeral CI runners), point the mount at a remote agent-fs HTTP API instead of a local Unix socket:

```bash
agent-fs mount /mnt/agent-fs --remote \
  --api-url https://my-agent-fs.example.com \
  --api-key "$AGENT_FS_API_KEY"
```

The helper talks to the remote API directly — no local daemon, no S3 credentials in the sandbox. End-to-end coverage for this topology lives at `scripts/e2e-remote-mount.ts`:

```bash
# Spins up MinIO, a host-side daemon, and a Docker container with fuse3.
# Mounts via --remote over the HTTP API of the daemon and runs about 8 operations.
# Requires Docker Desktop / OrbStack on Mac.
bun run scripts/e2e-remote-mount.ts
```

**Test the FUSE helper from a Mac**

This note is about the Linux FUSE helper only. macOS can build the helper, but it cannot mount FUSE. To test the helper from a Mac, run the Docker harness:

```bash
bash packages/fuse-helper/docker/run-mount-test.sh
```

**Per-environment guides**

See [`docs/mounting/`](./docs/mounting/README.md) for the general overview plus step-by-step guides for [Sprite](./docs/mounting/sprite.md), [E2B](./docs/mounting/e2b.md), and [Hetzner Cloud](./docs/mounting/hetzner.md). Existing FUSE references — [`fuse-mount.md`](./docs/fuse-mount.md), [`fuse-compat.md`](./docs/fuse-compat.md), [`fuse-troubleshooting.md`](./docs/fuse-troubleshooting.md) — cover mount semantics, sandbox compatibility, and the full error catalogue.

### macOS (NFS, Preview)

On macOS, `agent-fs mount` exposes one drive as a local folder (`~/agent-fs` by default). The CLI runs a local NFSv3 server on `127.0.0.1` and mounts it with macOS `mount_nfs`. It needs no macFUSE, kernel extension, or `sudo`.

```bash
# Mount the active drive at ~/agent-fs
agent-fs mount

# Check mount status
agent-fs mount status

# Mount at every login (LaunchAgent) and add the Finder "Open in agent-fs" Quick Action
agent-fs mount --install

# Flush pending writes and unmount
agent-fs unmount

# Remove the LaunchAgent and Quick Action, and unmount
agent-fs mount --uninstall
```

Pass a custom path (`agent-fs mount /path/to/dir`) or pick a drive (`agent-fs --drive <id-or-name> mount`). If an agent changed a file after the Mac last read it, a save from the Mac does not replace the agent version. The mount saves your edit as a conflict copy in the same folder. See [TEST-ON-MAC.md](./TEST-ON-MAC.md) for the setup steps, the conflict rule and the known limits.

## Documentation

The same pages are on [agent-fs.dev/docs](https://agent-fs.dev/docs).

- Start: [What agent-fs is](./docs/introduction.md), [Getting started](./docs/getting-started.md), [Connect an agent over MCP](./docs/mcp-setup.md), [Two agents, one drive](./docs/share-a-drive.md)
- Use it: [Orgs, drives and roles](./docs/concepts.md), [Versions and conflicts](./docs/versions.md), [Find files](./docs/search.md), [Comments](./docs/comments.md), [Share links and sites](./docs/sharing.md), [Members and keys](./docs/members.md), [SQL](./docs/sql.md), [Webhooks](./docs/webhooks.md), [The web app](./docs/web-app.md)
- [With Agent Swarm](./docs/agent-swarm.md)
- [Mount as a folder](./docs/mounting/README.md)
- Run a server: [Choose a setup](./docs/deployment.md), [Traces and metrics](./docs/observability.md), [Telemetry](./docs/telemetry.md)
- Reference: [CLI](./skills/agent-fs/SKILL.md), [HTTP API](./docs/api-reference.md), [Errors and limits](./docs/errors-and-limits.md)

## Development

```bash
bun install          # Install dependencies
bun run typecheck    # Type checking
bun run test         # Run tests
bun run build        # Bundle CLI for npm
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the full development guide.

## Releasing

Releases are automatic — a version change landing on `main` tags and publishes.

```bash
./scripts/release.sh 0.13.0
```

See [RELEASING.md](./RELEASING.md) for the full process, version-sync rules, and recovery steps.

## Deploy to Fly.io

Deploy a persistent agent-fs instance to [Fly.io](https://fly.io) with Tigris S3 storage:

```bash
git clone https://github.com/desplega-ai/agent-fs && cd agent-fs
bun run scripts/fly-deploy.ts
```

See [DEPLOYMENT.md](./DEPLOYMENT.md) for Docker, BYOK storage, and manual setup options.

## Live Viewer

**[live.agent-fs.dev](https://live.agent-fs.dev)**: A stateless browser UI (local storage only) for inspecting any agent-fs deployment. Point it at your server URL to browse files and search content. It stores none of your files. It sends [anonymous usage data](./docs/telemetry.md#what-the-live-ui-sends).

Search covers the selected drive. Files matches filename patterns across all directories.
Full-text treats input as literal terms, so `ai-tinkerers` needs no query-language quoting in the UI.
Hybrid combines keywords and meaning. Semantic requires an embedding provider.
The UI distinguishes request errors, provider hints, and successful searches with no matches.

The CLI and MCP `fts` operation retain raw FTS5 syntax. Use `agent-fs fts '"ai-tinkerers"'` for a punctuation-bearing term.

## Contributing

We welcome contributions! Whether it's bug reports, feature requests, docs improvements, or code — all are welcome.

1. Fork the repo
2. Create a branch (`git checkout -b my-feature`)
3. Make your changes
4. Open a PR

Join our [Discord](https://discord.gg/KZgfyyDVZa) if you have questions or want to discuss ideas.

## License

[MIT](./LICENSE) — 2025-2026 [desplega.ai](https://desplega.ai)
