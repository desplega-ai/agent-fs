# Getting started

Get from nothing to a first file that you can search, change and share.

agent-fs has two parts. A server keeps your files, their versions and the search index. The CLI on your machine sends your commands to that server.

## Install

You need [Bun](https://bun.sh) 1.4.0 or newer. To run a server on a Mac, you also need SQLite from [Homebrew](https://brew.sh):

```bash
# Only on a Mac
brew install sqlite

bun add -g @desplega.ai/agent-fs
agent-fs --version
# 0.18.61
```

Now run your own server (option A), or connect to one that exists (option B).

## Option A: run your own server

This server keeps your files on local disk. It needs no Docker and no S3 storage. Do this only on a machine that does not use agent-fs yet: `onboard` replaces the storage settings of an existing install, and can delete saved keys.

```bash
agent-fs onboard --filesystem -y
EMBEDDING_PROVIDER=local agent-fs daemon start
agent-fs ls /
```

```text
Setting up agent-fs...
...
Setup complete! Run `agent-fs daemon start` to begin.
...
Daemon started (PID: 70316)
Logs: /Users/you/.agent-fs/agent-fs.log
(empty directory)
```

The last line shows that the server answers, and that your drive has no files yet.

- `onboard` made your account and saved its key. The key, the database and the files are in `~/.agent-fs`.
- Only programs on your machine can reach this server, at `http://127.0.0.1:7433`.
- After a reboot, start the server again with the second command.
- At its first start, the server downloads an embedding model of about 150 MB, for search by meaning. It does this even if `onboard` printed `Embeddings: disabled`.
- The server sends anonymous usage data, which you can [turn off](./telemetry.md#opt-out).

> [!WARNING]
> Start the server with `EMBEDDING_PROVIDER=local` each time. Without it, the server sends the text of your files to OpenAI or Google if `OPENAI_API_KEY` or `GEMINI_API_KEY` is set. A `.env` file in the folder where you start it counts too.

For S3 storage, leave out `--filesystem`: `agent-fs onboard -y` starts MinIO in Docker. For your own bucket, a container or a team, see [Deployment](./deployment.md).

## Option B: connect to a server that exists

Ask the person who runs the server for its address. If you have a key for it, save both:

```bash
agent-fs config set apiUrl https://agent-fs.example.com
agent-fs config set apiKey YOUR_API_KEY
agent-fs ls /
```

A sandbox or a CI job can set `AGENT_FS_API_URL` and `AGENT_FS_API_KEY` instead. These variables win over the saved settings.

### Register if you have no key

```bash
agent-fs config set apiUrl https://agent-fs.example.com
agent-fs auth register you@example.com
agent-fs ls /
```

```text
Set apiUrl = "https://agent-fs.example.com"
Registered successfully!
API Key: af_f01152...
...
API key saved to config.
(empty directory)
```

- Keep a copy of the key. Nobody can show it to you again.
- A server can limit registration to some email domains. It then answers `Registration is not open for this email domain`.
- Your new drive is empty. To open the files of your team, ask for an invite to their drive, and [accept it](./members.md#accept-an-invite).

> [!WARNING]
> `auth register` replaces the key that `onboard` or an earlier `auth register` saved on this machine. If you still need that key, first copy it with `agent-fs config get auth.apiKey`.

## Write, read and search

Save a file, change it and find it again:

```bash
echo "Ship the Team plan in January." |
  agent-fs write /launch/plan.md -m "First draft"
agent-fs edit /launch/plan.md --old "January" --new "February" \
  -m "Legal needs more time"
agent-fs cat /launch/plan.md
agent-fs search "team plan"
agent-fs log /launch/plan.md
```

```text
✓ wrote /launch/plan.md (v1, 31 B)
✓ edited /launch/plan.md (v2, 1 change)
1  Ship the Team plan in February.
/launch/plan.md (score: 1.000)
  Ship the <b>Team</b> <b>plan</b> in February.
v2  2026-12-26 00:20:26Z  9c60cdad  [edit]
  Legal needs more time
  {"old":"January","new":"February"}

v1  2026-12-26 00:20:26Z  9c60cdad  [write]
  First draft
```

This page cuts long ids and keys. To save a file from your machine, use `agent-fs write /launch/logo.png --file logo.png`.

- The file is on your **drive** `default`, a tree of files. The drive is in your personal **org**, a group of accounts with its own drives. [Orgs, drives and roles](./concepts.md) has the rules.
- Each save makes a new **version**. `diff` compares two of them, and `revert` goes back to one. On S3 storage, both need bucket versioning: see [Versions and conflicts](./versions.md#which-storage-keeps-old-content).
- `search` looks for words, and for meaning if the server has an embedding model. On a new server, it waits for the model download. `fts` looks only for words and does not wait. [Find files](./search.md) compares all the ways to search.

## Share

By default, a share link opens one file in a browser for 24 hours, without an account:

```bash
agent-fs share-create /launch/plan.md
```

```text
http://127.0.0.1:7433/share/RhOHG1uj...

Expires: 2026-12-27 00:20:26Z (86400s)
Views:   unlimited
ID:      ca5f6a04  (revoke: agent-fs share-revoke ca5f6a04)
```

A link that starts with `http://127.0.0.1` opens only on your own machine. To share with others, run a [server that they can reach](./deployment.md#3-team-shared-server). [Share links and sites](./sharing.md) has passwords, view limits and websites.

An invite gives a person or an agent access to your whole drive:

```bash
agent-fs drive invite ana@example.com --role editor
```

```text
Pending: ana@example.com joins once they accept. Send them: rI5czSLY...
...
```

agent-fs sends no email, so send the token and the address of your server yourself. [Invite people and agents](./members.md) shows how they accept.

You can remove someone from your drive later, but not from your personal org. For a team, first [make a team org](./concepts.md#personal-orgs-and-team-orgs).

## If a step fails

| What you see | What to do |
|---|---|
| `command not found: agent-fs` | Add Bun's folder for global commands to your `PATH`: `export PATH="$(bun pm bin -g):$PATH"` |
| `This build of sqlite3 does not support dynamic extension loading` | Run `brew install sqlite`, then repeat the step |
| `Cannot connect to agent-fs daemon` | Check the address. For your own server, read `~/.agent-fs/agent-fs.log`. If you ran `auth register` without a connection, run it again: the first account exists only on your machine |
| `Daemon already running`, but `agent-fs ls /` cannot connect | Delete `~/.agent-fs/agent-fs.pid`, then run `agent-fs daemon start`. Do not run `daemon stop`: it can stop another program that has the same process ID |
| `No org context` | Run `agent-fs org list`. It shows if your key is wrong, or [works only in one org](./concepts.md#accounts-and-keys) |
| `User with this email already exists` | Use the key of that account. If it is lost, see [If you lost your API key](./members.md#if-you-lost-your-api-key) |
| The files of another account, after `auth register` | A key from `config set apiKey` wins. Save the new key there too |

## Next

- [Connect your AI client](./mcp-setup.md): Claude Code, Codex, Cursor or another MCP client.
- [Two agents, one drive](./share-a-drive.md): a tutorial with a review and a conflict.
- [The web app](./web-app.md): browse, edit and comment in a browser.
- [SQL](./sql.md) over CSV, Parquet and Excel files, and [webhooks](./webhooks.md) for changes.
- [Mounting](./mounting/README.md): use a drive as a folder.
- [CLI reference](https://agent-fs.dev/docs/cli), the text that `agent-fs docs` prints, and the [HTTP API](./api-reference.md).
