# AGENTS.md for agent-fs

> Machine-readable instructions for AI agents using agent-fs.
> Served from https://agent-fs.dev/AGENTS.md.

agent-fs is a sharable, searchable, persistent file system for AI agents. A
server keeps files, their versions and the search index. You talk to it through
the `agent-fs` CLI, MCP or HTTP.

## Set up

```sh
# Needs Bun 1.4.0 or newer. On a Mac, first: brew install sqlite
bun add -g @desplega.ai/agent-fs

# Your own server, files on local disk. Not on a machine that already uses agent-fs:
# onboard replaces its storage settings and can delete saved keys (S3, embedding, account)
agent-fs onboard --filesystem -y

# Start it like this each time. Without EMBEDDING_PROVIDER, a set OPENAI_API_KEY or
# GEMINI_API_KEY makes the server send the text of your files to OpenAI or Google
EMBEDDING_PROVIDER=local agent-fs daemon start

# Or a server that exists
export AGENT_FS_API_URL=https://agent-fs.example.com
export AGENT_FS_API_KEY=<your-api-key>

# Check either way. A new server can need a second to start
agent-fs ls /
```

## Core commands

| Task | Command |
|------|---------|
| Write | `echo "text" \| agent-fs write <path> -m "why"` |
| Read | `agent-fs cat <path>` |
| Exact bytes | `agent-fs download <path> -o <file>` |
| List | `agent-fs ls <path>` |
| Metadata | `agent-fs stat <path>` |
| Search by meaning and keyword | `agent-fs search '<query>'` |
| Keyword search | `agent-fs fts '<query>'` |
| Comment | `agent-fs comment add <path> --body '...'` |
| History | `agent-fs log <path>`, `agent-fs revert <path> --to <n>` |
| Invite to a drive | `agent-fs drive invite <email> --role editor` |

`agent-fs docs` prints every command and flag:
https://agent-fs.dev/docs/cli.md

## MCP

Run `agent-fs mcp` as a stdio MCP server, or connect to `<server>/mcp` with your
API key. Setup: https://agent-fs.dev/docs/mcp-setup.md

MCP works on the default drive of its account. For a drive that you were invited
to, use the CLI or HTTP.

To give an agent the CLI reference as a skill: `npx skills add desplega-ai/agent-fs`.

## Conventions

- Paths are POSIX-style. The leading `/` is optional.
- Drives hold files. Drive members see every file in the drive. You start on
  your personal drive; `--org` and `--drive` take an id or a name.
- Every write makes a new version.
- Add `--json` when you parse output.
- `search` without an embedding provider on the server matches keywords only.

## Self-hosting

https://agent-fs.dev/docs/deployment.md. Metadata lives in SQLite or Postgres,
files in S3-compatible storage or on local disk.

## Contributing

See https://github.com/desplega-ai/agent-fs/blob/main/CONTRIBUTING.md

## Links

- Docs index: https://agent-fs.dev/llms.txt
- Repository: https://github.com/desplega-ai/agent-fs
- Web app: https://live.agent-fs.dev
- License: MIT
