# MCP Setup Guide

Give your agent the tools to save, read and search files on an agent-fs server. This works in Claude Code, Codex, Cursor and other MCP clients.

First [install the CLI, and start or join a server](./getting-started.md). This command must work:

```bash
agent-fs ls /
```

Your client then needs one command, `agent-fs mcp`. It uses the server address and the key that the CLI saved.

> [!WARNING]
> The tools reach only your own drive `default`, not a drive that someone shares with you. See [Which files the tools reach](#which-files-the-tools-reach).

## Claude Code

```bash
claude mcp add --scope user agent-fs -- agent-fs mcp
claude mcp list
# agent-fs: agent-fs mcp - ✔ Connected
```

This adds the tools to all your projects. Claude Code saves the setting in `~/.claude.json`. If `claude mcp list` says `Not checked`, Claude Code does not trust this folder yet. Run the command in your home folder instead.

To add them for everyone who works on a repository, save this as `.mcp.json` in its root instead. Each person uses their own saved key:

```json title=".mcp.json"
{
  "mcpServers": {
    "agent-fs": {
      "command": "agent-fs",
      "args": ["mcp"]
    }
  }
}
```

Claude Code asks each person before it uses the file.

## Codex

```bash
codex mcp add agent-fs -- agent-fs mcp
# Added global MCP server 'agent-fs'.
```

This writes to `~/.codex/config.toml`. The Codex CLI, its IDE extension and the ChatGPT desktop app share that file:

```toml title="~/.codex/config.toml"
[mcp_servers.agent-fs]
command = "agent-fs"
args = ["mcp"]
```

To see if the server is connected, type `/mcp` in Codex.

- For one project only, put these lines in its `.codex/config.toml`. Codex reads that file only if you trust the project.
- Codex does not pass on `AGENT_FS_API_URL` and `AGENT_FS_API_KEY` from your shell. If you use them instead of saved settings, add `env_vars = ["AGENT_FS_API_URL", "AGENT_FS_API_KEY"]`.
- The Codex sandbox blocks the network for shell commands. The MCP tools work, but the CLI cannot reach your server. In the sandbox mode `workspace-write`, these lines open the network for every command:

  ```toml
  [sandbox_workspace_write]
  network_access = true
  ```

## Cursor

Save this as `~/.cursor/mcp.json`, or as `.cursor/mcp.json` in one project:

```json title="~/.cursor/mcp.json"
{
  "mcpServers": {
    "agent-fs": {
      "command": "agent-fs",
      "args": ["mcp"]
    }
  }
}
```

## Generic MCP Client (stdio transport)

Many clients take the same JSON as Cursor, in a file of their own. If yours has a form instead, enter the command `agent-fs` and the argument `mcp`.

`agent-fs mcp` speaks JSON-RPC over stdin and stdout. It passes each request on to your server.

## Connect over HTTP, without an install

The server also speaks MCP over Streamable HTTP, at `/mcp`. The client then needs only the server address and a key.

For Claude Code:

```bash
claude mcp add --scope user --transport http agent-fs \
  https://agent-fs.example.com/mcp \
  --header "Authorization: Bearer YOUR_API_KEY"
```

For Codex, which reads the key from this variable each time it starts:

```bash
export AGENT_FS_API_KEY=YOUR_API_KEY
codex mcp add agent-fs --url https://agent-fs.example.com/mcp \
  --bearer-token-env-var AGENT_FS_API_KEY
```

For Cursor and other clients with JSON settings (this file has your key, so do not commit it):

```json
{
  "mcpServers": {
    "agent-fs": {
      "type": "http",
      "url": "https://agent-fs.example.com/mcp",
      "headers": { "Authorization": "Bearer YOUR_API_KEY" }
    }
  }
}
```

For your own code, see [the `/mcp` endpoint](./api-reference.md#all-mcp).

## Check the connection

Ask your agent to call the agent-fs tools `health` and `whoami`. `health` answers:

```json
{
  "version": "0.18.61",
  "database": { "ok": true, "rootEntries": 1 },
  "s3": { "ok": true },
  "embeddings": { "configured": false }
}
```

- `s3` is the file storage, also on local disk.
- `"configured": false` means that the server has no [embedding model](#with-embeddings).
- `whoami` shows your account and your drives. The tools use the drive in `activeDrive`.

## Which files the tools reach

Always one drive: `default`, in the [personal org](./concepts.md#personal-orgs-and-team-orgs) of the account that the key belongs to. `drive switch`, `--drive` and `AGENT_FS_DEFAULT_DRIVE_ID` do not change this.

Your agent can accept an invite to another drive, and `whoami` then lists it. But its file tools stay on its own drive.

> [!WARNING]
> A file tool ignores a `driveId`, without an error. `write` reports success, and the file is in the agent's own drive.

To work on a shared drive, your agent needs the CLI or the [HTTP API](./api-reference.md). This command adds a skill to your project that teaches your agent the CLI:

```bash
npx skills add desplega-ai/agent-fs
```

For an agent that has only MCP, there are [other ways to share files](./concepts.md#share-files-with-an-agent-that-has-only-mcp).

## Available Tools

Each operation of agent-fs is a tool with the same name. [Operations](https://agent-fs.dev/docs/operations) lists them all, with parameters and examples. Below are the groups, and what to know when you use them over MCP.

### Content Operations

`write`, `edit`, `append`, `cat` and `tail` change and read text files. Each change makes a new version.

- `cat` returns the first 200 lines unless you set `limit`. If `truncated` is true in the answer, read on with `offset`.
- `write` takes up to 10 MiB of text. For an image or another binary file, use the CLI.
- If others change the same file, send [`expectedVersion`](./versions.md#stop-two-writers-from-overwriting-each-other), so that you do not overwrite their work.

### Navigation

`ls`, `tree`, `stat`, `glob`, `find` and `reveal` show which files there are. In `glob`, `*.md` finds files in the top folder only, and `**/*.md` in every folder. `glob` is case-sensitive, and `find` is not.

### File Management

`rm`, `mv` and `cp` work on one file, not on a folder.

After `mv`, the new path starts at version 1. The old versions and the comments [stay under the old path](./versions.md#what-a-move-does-to-the-history).

### Version Control

`log` shows the history, `diff` compares two versions, and `revert` goes back to one. `diff` and `revert` need [storage that keeps old content](./versions.md#which-storage-keeps-old-content): local disk, or S3 storage with bucket versioning.

### Search

`search`, `fts`, `grep` and `vec-search` look inside your files. `fts` takes a `pattern`, not a `query`. `grep` needs a `path`: use `/` for the whole drive.

### SQL and large files

`sql` runs [DuckDB SQL](./sql.md) over CSV, Parquet, Excel, JSON and SQLite files.

The `upload-` tools let a program upload a file of up to 5 GiB in parts. They need S3 storage.

### Sharing

`share-create`, `share-list` and `share-revoke` manage [share links](./sharing.md) to a file, or to a folder as a website. `share-list` does not show the links again.

`signed-url` makes a signed URL, a temporary download link. It needs S3 storage. On local disk it fails, or gives a web app link that needs a sign-in.

### Maintenance

`recent` lists the latest changes. `reindex` repairs the search index for files that failed.

### Comments

The `comment-` tools write, answer and resolve [comments](./comments.md). `comment-notification-list` is your inbox, and `drive-members` lists the people you can mention. Only the author can change or delete a comment.

`comment-list` shows the open comments. With `resolved: true`, you get the resolved ones too, not only them.

### Webhooks

The `webhook-` tools manage signed HTTP calls to your URL. The server sends them only if webhook delivery is on: see [Webhooks](./webhooks.md).

### Favorites

`favorite-add`, `favorite-remove` and `favorite-list` manage your own stars. Nobody else sees them.

### Identity & Member Management

These tools are not on the Operations page. The member tools work only on your personal org and its drives, and you need the `admin` role there. For a team org, use the CLI or HTTP: see [Invite people and agents](./members.md).

| Tool | What it does |
|---|---|
| `health` | Checks the database and the file storage, and shows if the server has an embedding model |
| `whoami` | Shows your account, your roles, and the drive that the tools use |
| `profile-get`, `profile-set` | Show or change your display name |
| `member-list` | Lists the members of the org, or of one drive if you send its `driveId` |
| `member-invite` | Invites an email address to your drive `default`, or to the `drives` that you list. Send the token or link from the answer yourself, because agent-fs sends no email |
| `member-invites` | Lists the open invites, or cancels one with `revokeId` |
| `invite-accept` | Accepts an invite to your email address |
| `member-add` | Adds a member of the org to a drive. It can raise a role, but never lowers it |
| `member-update-role` | Changes a role in the org, or on one drive if you send its `driveId` |
| `member-remove` | Removes someone from the drive in `driveId`. Without `driveId` it fails, because nobody can be removed from a personal org |

## Which Search Tool Should I Use?

If you are not sure, start with `search`. [Find files](./search.md#which-command-to-use) compares all the ways to search, with an example of each.

### With embeddings

With an embedding model on the server, `search` also finds files by meaning. `vec-search` works only with one. By default, a server uses a local model.

To use OpenAI or Gemini, set its key on the server, not in the MCP client. For another provider, also set `EMBEDDING_PROVIDER` there. [Embedding providers](./deployment.md#embedding-providers) lists them all.

## Environment Variables

To use another server or account than your CLI, set the address and the key in the client:

```json
{
  "mcpServers": {
    "agent-fs": {
      "command": "agent-fs",
      "args": ["mcp"],
      "env": {
        "AGENT_FS_API_URL": "https://agent-fs.example.com",
        "AGENT_FS_API_KEY": "YOUR_API_KEY"
      }
    }
  }
}
```

In `claude mcp add` and `codex mcp add`, put `--env NAME=value` after the name `agent-fs` and before `--`, once for each variable.

| Variable | What it does |
|---|---|
| `AGENT_FS_API_URL` | The address of the server. Always set `AGENT_FS_API_KEY` too, because a saved key does not go to this address |
| `AGENT_FS_API_KEY` | Your API key. It wins over a saved key |
| `AGENT_FS_API_HEADERS` | Extra request headers as a JSON object, for example for a gateway. They replace the saved `apiHeaders`, which do not go to an `AGENT_FS_API_URL` |
| `AGENT_FS_SOURCE` | A label for your changes in [`file.changed` webhooks](./webhooks.md#filechanged-payload), for example `task:1234` |
| `AGENT_FS_HOME` | The folder with the saved address and key. The default is `~/.agent-fs` |

With extra headers, `agent-fs mcp` stops at redirects, and an HTTP error shows only its status. The CLI has [the same rules](./api-reference.md#extra-api-request-headers-in-the-cli).

## Troubleshooting

### "No embedding provider configured"

A search result has this hint when the server has no embedding model. The usual cause is a provider without an API key. On the server, set [the key](./deployment.md#embedding-providers) or `EMBEDDING_PROVIDER=local`, and restart it.

### "Cannot connect to agent-fs"

`agent-fs mcp` stops with this message when the server does not answer, and also when it refuses your key. Your client may show only `Connection closed`. To find the reason, run:

```bash
agent-fs org list
```

| `org list` says | What to do |
|---|---|
| `Cannot connect to agent-fs daemon` | Start your own server with `EMBEDDING_PROVIDER=local agent-fs daemon start` (if it uses OpenAI or another provider, leave out `EMBEDDING_PROVIDER=local`), or save the right address with `agent-fs config set apiUrl`. The default is `http://127.0.0.1:7433` |
| `Invalid API key` | Save the right key with `agent-fs config set apiKey` |
| `This API key is limited to one org` | An org admin made this key. It does not work over MCP: use a key that you made yourself |
| Your orgs | Your saved settings work. Restart the client, and check its `env` block |

### Tools not appearing

1. Run `agent-fs mcp` in a terminal. It prints `MCP proxy connected`, or the reason why it stops. End it with Ctrl+C.
2. Restart the client if you changed its settings, or if the server was not running when the client started.
3. If the client says `ENOENT` or `not found`, it does not find `agent-fs` or Bun. This can happen in an app that you do not start from a terminal. Enter the full paths that `which bun` and `which agent-fs` print:

   ```json
   {
     "command": "/Users/you/.bun/bin/bun",
     "args": ["/Users/you/.bun/bin/agent-fs", "mcp"]
   }
   ```
