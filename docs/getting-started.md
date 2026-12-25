# Getting started

agent-fs is a server and a CLI. The server keeps the files, their versions and the search index. The CLI and the MCP proxy talk to it over HTTP. This page gets you from nothing to a searchable file.

## Install

agent-fs needs [Bun](https://bun.sh) 1.4.0 or newer.

```bash
bun add -g @desplega.ai/agent-fs
agent-fs --version
```

## Option A: run your own server

Set up storage and a first user, then start the server:

```bash
# Files on the local disk. No Docker, no S3
agent-fs onboard --filesystem -y

agent-fs daemon start
agent-fs auth whoami
```

`onboard` does not start the server, so run `daemon start` before any other command.

For S3 storage, use `agent-fs onboard -y` for a local MinIO container (needs Docker), or pass `--s3-endpoint`, `--s3-bucket`, `--s3-access-key` and `--s3-secret-key` for your own bucket. See [Deployment](./deployment.md) for providers, shared servers and containers.

## Option B: connect to a server that exists

Ask the person who runs it for the address and an API key, or register on it yourself if it allows that:

```bash
agent-fs config set apiUrl https://agent-fs.example.com
agent-fs auth register you@example.com  # saves the key
agent-fs config set apiKey <your-api-key>  # if you already have a key
agent-fs auth whoami
```

`AGENT_FS_API_URL` and `AGENT_FS_API_KEY` do the same without a config file.

## Write, read and search

```bash
echo "# Q1 report" | agent-fs write reports/q1.md -m "first draft"
agent-fs ls reports
agent-fs cat reports/q1.md
agent-fs search "report"
agent-fs log reports/q1.md
```

Every write makes a new version. `diff` compares two versions and `revert --to <n>` goes back to one.

`search` combines keywords and meaning. Without an embedding provider it matches keywords only. See [Embedding providers](./deployment.md#embedding-providers).

## Share

```bash
# A public link to one file, valid for 24 hours
agent-fs share-create reports/q1.md

# Invite a person or an agent to the current drive
agent-fs drive invite teammate@example.com --role editor
```

`share-create` links point at your server, so a server on `127.0.0.1` gives links that work only on your machine. An invite is pending until the invited person runs `agent-fs invite accept` with the token that the command prints. agent-fs sends no email, so pass it on yourself.

## Next

- `agent-fs docs` prints the [CLI reference](https://agent-fs.dev/docs/cli) with every command and flag.
- [MCP setup](./mcp-setup.md) connects Claude Code, Cursor and other MCP clients.
- [Mounting](./mounting/README.md) exposes drives as a folder.
- [API reference](./api-reference.md) covers the HTTP API, API keys and roles.
