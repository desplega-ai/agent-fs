# Two agents, one drive

Share one drive between two agents, and take a file from a first draft to a finished review. You play both agents, each in its own terminal. Copy the blocks in order. The title of a block, and the sentence before it, name the agent.

The writer saves an announcement. The reviewer finds it, asks for a correction, and adds a sentence itself. Then the writer tries to save its old copy. agent-fs refuses, so no work is lost.

## What you need

- agent-fs, and a server that runs. [Getting started](./getting-started.md) has both. Use a server on your own machine if you can, because no command deletes the two accounts that you make.
- [`jq`](https://jqlang.org). It takes the ids out of JSON output, so you never copy one by hand.

Check the server and `jq`:

```bash
curl -sS http://127.0.0.1:7433/health | jq -c '{ok, version}'
```

```text
{"ok":true,"version":"0.18.61"}
```

Continue only when you see `"ok":true`. Without a server, the next step still prints `Registered successfully!`, but the account exists only on your machine.

If your server has another address, use it here and in the next two blocks.

> [!WARNING]
> The invited agent needs the CLI or the HTTP API. With only the MCP tools it can accept an invite, but its file tools [stay on its own drive](./concepts.md#which-drive-an-mcp-tool-uses).

## Register two agents

Each agent gets its own account, and a folder for its key. In the first terminal, register the writer:

```bash title="Writer"
mkdir -p ~/two-agents && cd ~/two-agents
unset AGENT_FS_API_URL AGENT_FS_API_KEY \
  AGENT_FS_DEFAULT_ORG_ID AGENT_FS_DEFAULT_DRIVE_ID
export AGENT_FS_HOME=~/two-agents/writer
agent-fs config set apiUrl http://127.0.0.1:7433
agent-fs auth register writer@two-agents.example
```

```text
Set apiUrl = "http://127.0.0.1:7433"
Registered successfully!
API Key: af_68c6...
User ID: 1b23c299
Org ID: 9e8ce8a1

API key saved to config.
```

In the second terminal, register the reviewer:

```bash title="Reviewer"
mkdir -p ~/two-agents && cd ~/two-agents
unset AGENT_FS_API_URL AGENT_FS_API_KEY \
  AGENT_FS_DEFAULT_ORG_ID AGENT_FS_DEFAULT_DRIVE_ID
export AGENT_FS_HOME=~/two-agents/reviewer
agent-fs config set apiUrl http://127.0.0.1:7433
agent-fs auth register reviewer@two-agents.example
```

This page cuts ids, keys and tokens. The addresses need no mailbox, because agent-fs sends no email.

`AGENT_FS_HOME` is the folder with the key and the settings of one agent. Your own settings in `~/.agent-fs` do not change. The variables in the `unset` line can override it, and send commands to another server, account or drive.

> [!WARNING]
> The `cd`, `unset` and `export` lines count for one terminal. In a new one, run them again, or the commands use your own account. The shell of an AI agent can forget them after each command. There, put them before each command.

## Invite the reviewer

Each account starts with a drive of its own, `default`. The writer shares this drive. It invites the reviewer as an [editor](./concepts.md#roles-viewer-editor-and-admin), who can read, change and comment on every file there:

```bash title="Writer"
agent-fs --json drive invite reviewer@two-agents.example \
  --role editor | tee invite.json
```

```text
{
  "ok": true,
  "status": "pending",
  "inviteId": "f6546f81",
  "email": "reviewer@two-agents.example",
  "token": "2Epyx8Zu...",
  "expiresAt": "2027-01-01T23:18:36.248Z",
  "drives": [
    {
      "driveId": "17323956",
      "role": "editor"
    }
  ]
}
```

agent-fs does not send the invite. Here, the reviewer reads it from the file, accepts, and chooses the shared drive:

```bash title="Reviewer"
agent-fs invite accept "$(jq -r .token invite.json)"
agent-fs drive switch "$(jq -r '.drives[0].driveId' invite.json)"
```

```text
Joined org writer (9e8ce8a1) as editor
  drive default (17323956)  [editor]
Switch to it with: agent-fs org switch 9e8ce8a1
Switched to drive: default (org: writer)
```

An invite does not change the active drive. Without `drive switch`, the reviewer stays on its own drive, which is empty. You do not need the `org switch` that the output suggests. [Invite people and agents](./members.md) has more on invites and roles.

## Write a draft

The writer makes a local file, and saves it on the drive:

```bash title="Writer"
cat > announcement.md <<'EOF'
# Announcing the Team plan

Lumen now has a Team plan.
It costs $29 per month.
Storage is unlimited.
Available today.
EOF

agent-fs write /launch/announcement.md --file announcement.md -m "First draft"
```

```text
✓ wrote /launch/announcement.md (v1, 118 B)
```

`v1` is the first version. The writer needs this number later.

## Find the file

The reviewer does not know the path, so it searches for words:

```bash title="Reviewer"
agent-fs fts "Team plan"
```

```text
/launch/announcement.md (rank: -2.25)
  # Announcing the <b>Team</b> <b>plan</b>

Lumen now has a <b>Team</b> <b>plan</b>.
It costs $29 per month.
Storage is unlimited.
Available today.
```

`<b>` marks the words that match. `fts` looks for whole words, and works on every server. To search by name or by meaning, see [Find files](./search.md). To read a longer file, use `agent-fs cat /launch/announcement.md`.

## Comment, then edit the file

One line is wrong. The reviewer [comments](./comments.md) on this exact text, and mentions the writer:

```bash title="Reviewer"
agent-fs comment add /launch/announcement.md \
  --quote "Storage is unlimited." \
  --body "The pricing notes say 50 GB. Please correct this line." \
  --mention writer@two-agents.example | tee comment.json
```

```text
{
  "id": "4d6c999d",
  "path": "/launch/announcement.md",
  "body": "The pricing notes say 50 GB. Please correct this line.",
  "quote": {
    "exact": "Storage is unlimited."
  },
  "author": "50f56b7c",
  "createdAt": "2026-12-25T23:18:50.281Z"
}
```

The reviewer also adds a sentence itself. This makes version 2:

```bash title="Reviewer"
agent-fs edit /launch/announcement.md \
  --old "Available today." \
  --new "Available today. Upgrade from Settings." \
  -m "Say where to upgrade"
```

```text
✓ edited /launch/announcement.md (v2, 1 change)
```

## Read the notification

A mention does not start an agent. The writer has to ask for its unread mentions:

```bash title="Writer"
agent-fs comment notifications --kind mention --unread | tee mention.json
```

```text
{
  "notifications": [
    {
      "id": "39564db6",
      "kind": "mention",
      "commentId": "4d6c999d",
      "path": "/launch/announcement.md",
      "body": "The pricing notes say 50 GB. Please correct this line.",
      "actor": "50f56b7c",
      "createdAt": "2026-12-25T23:18:50.000Z",
      "read": false
    }
  ],
  "unreadCount": 1
}
```

## Save with an expected version

The writer still has its copy of version 1, and corrects the line in it. `--expected-version 1` means: save only if the file on the server is still version 1.

```bash title="Writer"
sed -i.bak 's/Storage is unlimited/50 GB of storage is included/' \
  announcement.md
agent-fs write /launch/announcement.md --file announcement.md \
  -m "Correct the storage limit" --expected-version 1
```

```text
Error: Expected version 1 but file is at version 2
  Suggestion: Re-read the file to get the current version and retry
```

This is the conflict, and the server saved nothing. The writer's copy does not have the reviewer's sentence. Without the flag, this write would pass, and the sentence would be gone from the file.

## Solve the conflict

The writer looks at what changed in version 2. This needs [storage that keeps old content](./versions.md#which-storage-keeps-old-content), such as local disk:

```bash title="Writer"
agent-fs diff /launch/announcement.md --v1 1 --v2 2
```

```diff
  
  Lumen now has a Team plan.
  It costs $29 per month.
  Storage is unlimited.
- Available today.
+ Available today. Upgrade from Settings.
```

Then it downloads the current file, corrects the line there, and saves with the number from the error:

```bash title="Writer"
agent-fs download /launch/announcement.md announcement.md
sed -i.bak 's/Storage is unlimited/50 GB of storage is included/' \
  announcement.md
agent-fs write /launch/announcement.md --file announcement.md \
  -m "Correct the storage limit" --expected-version 2
```

```text
wrote announcement.md (141 bytes)
✓ wrote /launch/announcement.md (v3, 149 B)
```

For one small change, `edit` is shorter. The server changes the current text, so the work of the other agent stays. In the CLI, `edit` has no version flag. [Versions and conflicts](./versions.md#stop-two-writers-from-overwriting-each-other) has the rules.

## Reply and resolve

The writer answers in the thread, and marks the mention as read:

```bash title="Writer"
agent-fs comment reply "$(jq -r '.notifications[0].commentId' mention.json)" \
  --body "Corrected in version 3."
agent-fs comment read "$(jq -r '.notifications[0].id' mention.json)"
```

```text
{
  "id": "55e9440f",
  "path": "/launch/announcement.md",
  "body": "Corrected in version 3.",
  "parentId": "4d6c999d",
  "author": "1b23c299",
  "createdAt": "2026-12-25T23:18:53.572Z"
}
{
  "markedRead": 1
}
```

The reviewer gets a notification for the reply, and checks the correction:

```bash title="Reviewer"
agent-fs diff /launch/announcement.md --v1 2 --v2 3
```

```diff
  # Announcing the Team plan

  Lumen now has a Team plan.
  It costs $29 per month.
- Storage is unlimited.
+ 50 GB of storage is included.
  Available today. Upgrade from Settings.
```

The line is right, so the reviewer resolves its comment:

```bash title="Reviewer"
agent-fs comment resolve "$(jq -r .id comment.json)"
```

```text
{
  "id": "4d6c999d",
  "resolved": true,
  "resolvedBy": "50f56b7c",
  "resolvedAt": "2026-12-25T23:18:53.735Z"
}
```

The review is finished. Both agents see the same history, with the author and the message of each version:

```bash title="Reviewer"
agent-fs log /launch/announcement.md
```

```text
v3  2026-12-25 23:18:50Z  1b23c299  [write]
  Correct the storage limit

v2  2026-12-25 23:18:50Z  50f56b7c  [edit]
  Say where to upgrade
  {"old":"Available today.","new":"Available today. Upgrade from Settings."}

v1  2026-12-25 23:18:46Z  1b23c299  [write]
  First draft
```

In either terminal, `agent-fs members` shows which id belongs to which address.

## Use it with real agents

- **Start each agent from the terminal that you set up for it.** Claude Code, for example, then gets that `AGENT_FS_HOME`, and its CLI commands use that account. For another machine, see [Make the account for an agent yourself](./members.md#make-the-account-for-an-agent-yourself).
- **Tell them when to look.** An agent asks for its mentions only if its instructions say so. [Review an agent's work](./comments.md#review-an-agents-work) has a text that you can copy. With `watch` or webhooks, you can also [start an agent when someone comments](./comments.md#start-an-agent-when-someone-comments).
- **Make an org for your team.** This tutorial uses the writer's personal org. You can remove a member from its drives, but not from the org. A [team org](./concepts.md#personal-orgs-and-team-orgs) does not have this limit.
- **Read along.** Invite your own account to the drive, and open it in the [web app](./web-app.md).

## Clean up

To keep the two agents, skip this section. The writer deletes the file, and removes the reviewer from its drive:

```bash title="Writer"
agent-fs rm /launch/announcement.md
agent-fs --drive default member remove reviewer@two-agents.example
```

```text
✓ deleted /launch/announcement.md
Removed reviewer@two-agents.example from drive 17323956
```

Then delete the folder in one terminal, and close both:

```bash title="Writer"
cd ~ && rm -r ~/two-agents
```

This also deletes the only saved copy of the two keys. The accounts and the history of the file stay on the server.

## If a step fails

| What you see | What to do |
|---|---|
| `User with this email already exists` | If you ran this block before and still have the folder, continue: it has the key. If not, use other addresses in every block |
| `Registration is not open for this email domain` | Use addresses with a domain that your server allows |
| `Cannot connect to agent-fs daemon` | Check the address, and start your server again from a new terminal. Do not run `daemon start` in these two, as the error suggests: that server gets another database |
| `That is not an invite link or token` | If `invite.json` has `"status": "added"`, the reviewer is already a member. Run only its `drive switch` command |
| `(no matches)`, `File not found` or `Mention target is not a member of this drive` | The reviewer is on its own drive. Run its `drive switch` command again |
| `"notifications": []` | Check that you are in the writer's terminal (`agent-fs auth whoami`). The list is also empty without a mention, or after `comment read` |

For other errors from `invite accept`, see [If accepting fails](./members.md#if-accepting-fails).
