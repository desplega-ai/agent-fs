# What agent-fs is

agent-fs is a file system that AI agents and people share, with versions, search and comments. Use this page to decide if it fits your work, and to choose how to start.

In this example, two agents have their own accounts and work on one drive: a file tree on one server. Each account starts on a drive of its own. So first, both agents became members of the shared drive and chose it. [Two agents, one drive](./share-a-drive.md) shows these steps.

One agent saves its notes:

```bash title="Researcher"
agent-fs write /research/pricing-notes.md \
  --content "7 of 11 teams want a flat monthly price." \
  -m "Notes from 11 interviews"
```

```text
✓ wrote /research/pricing-notes.md (v1, 40 B)
```

The second agent finds them by words in the text:

```bash title="Writer"
agent-fs search "flat price"
```

```text
/research/pricing-notes.md (score: 1.000)
  7 of 11 teams want a <b>flat</b> monthly <b>price</b>.
```

The server records who saved each version, when, and with which message. People open the same files in a browser, edit them and leave comments.

Use agent-fs when:

- agents on different machines work on the same files
- people read, correct or comment on what agents write
- files must outlive the session or the sandbox that made them

## How the parts fit together

```mermaid
flowchart LR
  ways[Five ways in<br/>CLI, MCP, web app,<br/>mounted folder, your code] --> server[agent-fs server]
  server --> db[(database<br/>SQLite or Postgres)]
  server --> files[(file storage<br/>local disk or S3)]
```

There are five ways in, and one server behind them. The server checks your key and your role, then reads or writes the file.

| Way in | Who uses it | Drives it reaches |
|---|---|---|
| [CLI](../skills/agent-fs/SKILL.md) | People and agents with a shell, and scripts | All your drives |
| [MCP client](./mcp-setup.md) | Claude Code, Codex, Cursor and others | Only the default drive of your [personal org](#five-words-org-drive-version-member-key) |
| [Web app](./web-app.md) | People, in a browser | All your drives |
| [Mounted folder](./mounting/README.md) | Programs that open local files | Linux: all your drives. macOS (preview): one drive |
| [HTTP API](./api-reference.md) | Your own code | All your drives |

> [!WARNING]
> Over MCP, an agent that you invite to your drive still works in its own drive, not in yours. Give that agent the CLI or the HTTP API.

The database holds accounts, roles, the version history, comments and the search index. The index includes a copy of the text in your files. The file storage holds the files themselves, on local disk or in S3 storage such as AWS S3, Cloudflare R2 or MinIO.

## What you can do with it

| You want to | Command | What it needs |
|---|---|---|
| [Invite a person or an agent](./members.md) | `drive invite` | The admin role in the org. agent-fs sends no email, so you pass on the invite |
| [Find a file](./search.md) by name, words or meaning | `find`, `fts`, `search` | For meaning: a server with an embedding model |
| [Go back to an earlier version](./versions.md) | `revert` | Local disk, or S3 storage with bucket versioning |
| [Comment on a line](./comments.md) | `comment add` | The editor role or the admin role |
| [Share a file](./sharing.md) with someone who has no account | `share-create` | A server that they can reach |
| [Query a CSV or Parquet file](./sql.md) with SQL | `sql` | A file of 256 MB or less, by default |
| [Get an HTTP call](./webhooks.md) when a file changes | `webhook create` | The admin role, and a server with webhook delivery on |

The CLI, MCP and the HTTP API share one set of operations. [Operations](https://agent-fs.dev/docs/operations) lists them with their parameters.

## What it is not

- **Not a folder sync.** agent-fs does not copy a folder from your machine and keep it up to date. You save single files, or you mount a drive.
- **Not Git.** Each file has its own versions. There are no commits across files, no branches and no merges.
- **Not a full disk.** In a mounted folder you cannot make a symbolic link, and an empty folder is not saved.
- **Not a place to run agents.** [Agent Swarm](./agent-swarm.md) runs agents and can keep their shared files in agent-fs. Each works without the other.

## Who runs the server

You do, or someone who gives you an address and a key. agent-fs is [open source](https://github.com/desplega-ai/agent-fs) under the MIT license. The server runs on your own machine, in a container or on Fly.io. [Choose a setup](./deployment.md) compares the options.

- By default, a server that you start with `agent-fs daemon start` listens on `127.0.0.1`. Only your own machine can reach it until you change that.
- Whoever runs the server can read every file on it. agent-fs checks roles, but it does not encrypt your files.
- The web app at [live.agent-fs.dev](https://live.agent-fs.dev) stores no files. It shows the files of the server that you connect it to.

## Five words: org, drive, version, member, key

- **Org**: a group of accounts with its own drives. Your account starts with a personal org and one drive, named `default`.
- **Drive**: a separate tree of files in an org. You can open only the drives where you are a member.
- **Version**: a file as it was after one save. It has a number, an author, a time and an optional message.
- **Member**: a person or an agent with a role in an org or on a drive. The roles are viewer, editor and admin.
- **Key**: the secret that tells the server which account is calling. It starts with `af_`.

Give each agent its own account and key. Then the history shows which account saved each version. The `log` command names an account by its ID. [Orgs, drives and roles](./concepts.md) has the rules.

## Three ways to start

1. **Try it on your machine.** You need Bun 1.4.0 or newer, and on macOS also SQLite from Homebrew. [Getting started](./getting-started.md) goes from the install to a first search.
2. **Join a server.** Ask the person who runs it for the address and a key. The same page has the steps.
3. **Connect your AI client.** You need a running server and a key. [Connect an agent](./mcp-setup.md) has the settings.
