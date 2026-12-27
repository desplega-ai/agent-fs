# Orgs, drives and roles

See which drives your account can open, what you can do on each one, and which drive a command or an MCP tool uses.

```bash
agent-fs drive list
```

```text
researcher [admin]  (personal)
  40f452d5  default  (default)

lumen [viewer]  (active)
  ad6594c9  launch  (active)
```

This output is from an agent. Commands need full ids. This page cuts them to 8 characters.

- The agent is a member of two **orgs**: its personal org `researcher`, and the team org `lumen`.
- It can open one **drive**, a separate tree of files, in each org.
- `[admin]` and `[viewer]` are its **roles** in the orgs. Its role on each drive is separate. The MCP tool `whoami` shows it.
- Its CLI commands use the active drive, `launch`. Its MCP tools [always use the other one](#which-drive-an-mcp-tool-uses), `40f452d5`.

## Accounts and keys

An account is one email address, for a person or an agent. `agent-fs auth register <email>` makes one, if the server accepts your email domain.

> [!WARNING]
> `auth register` can replace the key that is saved on your machine, without a question. If you have no copy, you lose your account. For an agent, first [make its own config folder](./members.md#make-the-account-for-an-agent-yourself).

An account can have several keys, such as one for each machine. A key that an org admin made for you works only in that org:

- In the CLI, pass `--org <id>` or set `AGENT_FS_DEFAULT_ORG_ID`. The org name and `drive switch` do not work with this key, and `drive list` works only with `--org <id>`. If you are not on the org's default drive, add `--drive <name or id>`.
- It does not work over MCP. `agent-fs mcp` stops with `Cannot connect to agent-fs`.

Roles and history belong to the account, so give each agent its own. See [Invite people and agents](./members.md) for keys.

## Personal orgs and team orgs

Every account starts with a personal org and one drive in it, `default`.

You can invite others to a personal org, but you cannot remove them from it, only from its drives. For shared work, make a team org. Only the HTTP API can do this. Set the two variables to your server's URL and your key:

```bash
curl -X POST "$AGENT_FS_API_URL/orgs" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "lumen"}'
```

```json
{"id":"c01a4aa8","name":"lumen"}
```

You are its admin. Its first drive, `default`, always stays its default drive.

## Drives

Each drive has its own members, history, comments, webhooks and search. Only an org admin can make a drive:

```bash
agent-fs --org lumen drive create launch
```

```json
{
  "id": "ad6594c9",
  "name": "launch"
}
```

- You become its admin, and its only member until you add others.
- Everyone who is not a member gets `Drive not found`.
- `mv` and `cp` stay inside one drive. To copy a file to another drive, without its history, download it and write it:

  ```bash
  agent-fs --drive launch download /launch/brief.md -o brief.md &&
    agent-fs --drive interviews write /launch/brief.md --file brief.md
  ```

  Do not pipe one command into the other. If the download fails, `write` saves an empty file.

- No command renames or deletes a drive or an org, so choose the name with care. If two drives in an org have the same name, `--drive` needs the id.

## Roles: viewer, editor and admin

Your role on a drive decides what you can do with its files:

| On a drive, you can | viewer | editor | admin |
|---|---|---|---|
| Read and search files, run SQL, see history and comments | yes | yes | yes |
| Make a public share link to a file or a folder | yes | yes | yes |
| Write, move, delete and restore files | no | yes | yes |
| Add, resolve and reopen comments | no | yes | yes |
| Add org members to the drive, change their roles, remove them | no | no | yes |
| Set up webhooks, revoke everyone's share links, run `reindex` | no | no | yes |

> [!WARNING]
> Every role, viewer included, can publish any file on the drive with a [share link](./sharing.md).

In the org, viewer and editor are the same: you are a member. An org admin can also make drives, set up webhooks for the whole org, and manage the members of the org and of every drive. To open a drive, an admin needs a role on it, and can add themselves.

To let someone edit files, change their role on the drive. Without `--drive`, the same command changes only their role in the org:

```bash
agent-fs --drive launch member update-role researcher@agents.example --role editor
```

You cannot remove the last admin of an org or a drive, or lower their role.

## Which drive a command uses

The CLI takes the first of these that is set:

1. `--drive <name or id>`, for one command. The CLI finds the org by itself.
2. The drive that you saved with `agent-fs drive switch <id>`. It wins over the environment.
3. The default drive of an org. The org comes from `--org`, then from `org switch`, then from `AGENT_FS_DEFAULT_ORG_ID`.
4. The drive `default` in your personal org.

See the result and its source:

```bash
agent-fs drive current
```

```text
org:    c01a4aa8
drive:  ad6594c9  launch
source: config (org switch)
```

The source `config` is a saved choice, `env` is the environment, and `server default` is neither. `drive current` ignores `--drive` and `--org`.

> [!WARNING]
> Do not choose a drive with `AGENT_FS_DEFAULT_DRIVE_ID`. Only some commands use it, such as `download`, `comment`, and `write` with `--file` or a pipe. These do not: `ls`, `cat`, `edit`, `search`, `sql` and `write --content`. Use `drive switch` or `--drive` instead.

Two errors mean that the org or the drive is wrong:

- `No default drive for org`: the org is misspelled, you are not in it, or you are not on its default drive. Check the org with `agent-fs org list`. If it is right, run `agent-fs drive switch <id>`. Do not run `org switch`, although `invite accept` suggests it.
- `Drive not found` after `--org`: your saved drive is in another org. Use `--drive` instead.

If you are in the org, but not on its default drive, `download`, `comment` and `write --file` do not fail: they use another of your drives in that org.

For operations over [HTTP](./api-reference.md), the URL names the org, and `driveId` in the body names the drive. Without `driveId`, the server uses the default drive of the org.

## Which drive an MCP tool uses

Always the drive `default` in the personal org of the key's account. No setting, flag or environment variable changes this.

An invite does not change it. `invite-accept` works, and `whoami` lists the new drive. But file tools stay on `activeDrive`, and member tools on `activeOrg`:

```json title="Part of the whoami result"
{
  "activeOrg": "f9b7a1e5",
  "activeDrive": "40f452d5",
  "memberships": [
    {
      "orgName": "researcher",
      "drives": [{ "driveId": "40f452d5", "driveName": "default", "role": "admin" }]
    },
    {
      "orgName": "lumen",
      "drives": [{ "driveId": "ad6594c9", "driveName": "launch", "role": "editor" }]
    }
  ]
}
```

> [!WARNING]
> A file tool ignores a `driveId`, without an error. `write` reports success, and the file is in the agent's own drive.

### Share files with an agent that has only MCP

An invite cannot bring this agent to your drive. Do one of these instead:

- Give the agent the CLI or the HTTP API. Both reach all its drives.
- Work on the agent's drive. It invites you with its tool `member-invite`, and you open the drive with the CLI or the web app.
- Give several MCP clients keys of one account. They all work on its drive, but the history shows one author.
