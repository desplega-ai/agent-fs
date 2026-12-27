# Invite people and agents

Give a person or an agent access to a drive, change or end that access, and manage API keys. To send an invite, you must be an admin of the [org](./concepts.md).

```bash
agent-fs --drive launch drive invite reviewer@agents.example --role editor
```

```text
Pending: reviewer@agents.example joins once they accept. Send them: XQSWoX...
  They sign in as reviewer@agents.example (or register it), then run: agent-fs invite accept XQSWoX...
  Expires: 2027-01-01T22:56:05.427Z
  Grants once accepted, org role editor:
  drive launch (f019d63d)  [editor]
```

agent-fs sends no email. Send the token and the address of your server yourself. The token works once, for 7 days, and only for an account with the invited address.

Keep the token secret. If the address has no account yet, anyone with the token can register it and join.

If the server has an [`appUrl`](./web-app.md#connect-to-your-server), you get a link instead of a token. In the web app, use **Invite people** on the Members page.

Your commands need full ids and tokens. This page cuts them.

## One drive, several drives or the whole org

An org member can open only the drives where they have a role. No invite covers all drives, or drives that you make later.

```bash
# Someone new, to one drive
agent-fs --drive launch drive invite ana@lumen.example --role editor

# Or to several drives, each with its own role. This invite replaces the one above
agent-fs --org lumen member invite ana@lumen.example \
  --role viewer --to launch:editor --to interviews
```

- In `member invite`, `--role` is the role in the org. A drive without its own role gets the same one. Without `--to`, the person gets only the drive `default`.
- Without `--drive` or `--org`, you invite to your current org. That can be your personal org, which the MCP tool `member-invite` always uses.

> [!WARNING]
> `drive invite --role admin` makes the person an admin of the whole org, who can give themselves every drive. For an admin of one drive only, use `member invite` with `--role viewer --to launch:admin`.

## Accept an invite

> [!WARNING]
> `auth register` replaces the key that `onboard` or an earlier `auth register` saved on this machine. If you still need that key, first copy it with `agent-fs config get auth.apiKey`, or give the new account [its own config folder](#make-the-account-for-an-agent-yourself).

```bash tab="CLI"
# If you have an account on this server, leave out `auth register`
agent-fs config set apiUrl https://agent-fs.example.com
agent-fs auth register reviewer@agents.example

# Takes the token, or the link in quotes
agent-fs invite accept XQSWoX...
# Joined org lumen (d1e68874) as editor
#   drive launch (f019d63d)  [editor]
# Switch to it with: agent-fs org switch d1e68874

agent-fs drive switch f019d63d
# Switched to drive: launch (org: lumen)
```

```bash tab="HTTP"
# AGENT_FS_API_URL is the address of the server.
# The answer has your key in `apiKey`. Put it in AGENT_FS_API_KEY
curl -X POST "$AGENT_FS_API_URL/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"email": "reviewer@agents.example"}'

# TOKEN is the invite token. The answer has `orgId`, and `driveId` for each drive
curl -X POST "$AGENT_FS_API_URL/invites/$TOKEN/accept" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY"
```

- Use `drive switch`, not the `org switch` from the output. That one needs a role on the drive `default`.
- In a browser, [open the link](./web-app.md#accept-an-invite).
- Over MCP, an agent's file tools always stay on its own drive. [Give it the CLI or HTTP](./concepts.md#share-files-with-an-agent-that-has-only-mcp).

### Make the account for an agent yourself

In a new terminal, first give the agent its own config folder. Its email address needs no mailbox.

```bash
export AGENT_FS_HOME=~/agents/reviewer
# These two win over the config folder
unset AGENT_FS_API_KEY AGENT_FS_API_URL
agent-fs config set apiUrl https://agent-fs.example.com
agent-fs auth register reviewer@agents.example
agent-fs invite accept XQSWoX...
agent-fs drive switch f019d63d
```

> [!WARNING]
> Without this folder, `auth register` can replace your own saved key without a question. If you have no copy, you lose your account.

Start the agent with the same `AGENT_FS_HOME`. On another machine, give it `AGENT_FS_API_URL` and `AGENT_FS_API_KEY`, and run `drive switch` there.

### If accepting fails

| Message | What to do |
|---|---|
| `Missing or invalid Authorization header` | Run `auth register` first |
| `User with this email already exists` | Save the key of that account with `agent-fs config set apiKey`, then accept |
| `Invalid API key` | Run `auth register` again, then accept. If it says `User with this email already exists`, the CLI still uses an older key. Unset `AGENT_FS_API_KEY`, and save the new key with `agent-fs config set apiKey`. This replaces the older key, so copy that one first if you still need it: `agent-fs config get apiKey` |
| `This invite is for ...` | Use the key of the invited address. If you just registered it, the CLI still uses an older key: see `Invalid API key` |
| `Invite not found or no longer valid` | The token is used, revoked, replaced or older than 7 days. Ask for a new one |
| `Registration is not open for this email domain` | Ask the person who runs the server to [allow the domain](./api-reference.md#post-authregister) |

## Add a member to one more drive

Someone who is already in the org does not need to accept anything:

```bash
agent-fs --drive interviews member add reviewer@agents.example --role viewer
# Added reviewer@agents.example on drive interviews as viewer
```

An admin of the drive can run this too. Until the person accepts their first invite, it fails with `Not a member of this org`.

## See, replace or cancel an invite

```bash
agent-fs --org lumen member invite guest@lumen.example --role viewer

agent-fs --org lumen member invites
# 4c113b6e  guest@lumen.example  [viewer]  drives: default:viewer  expires 2027-01-01T22:56:21.000Z

agent-fs --org lumen member invite-revoke 4c113b6e
# Revoked invite 4c113b6e
```

If a token is lost, invite the same address again.

## Change a role

```bash
# For admins. Everyone on the drive can run `agent-fs members`, which shows no roles
agent-fs --drive launch member list
# you@lumen.example  [admin]
# ana@lumen.example  [editor]
# reviewer@agents.example  [editor]

agent-fs --drive launch member update-role reviewer@agents.example --role viewer
# Updated reviewer@agents.example to viewer (drive f019d63d)
```

Without `--drive`, both commands are about roles in the org. For files, only the role on the drive counts.

An invite or `member add` can raise a role, but never lowers it.

## Remove someone

```bash
# From one drive
agent-fs --drive launch member remove ana@lumen.example
# Removed ana@lumen.example from drive f019d63d

# From the org and all its drives
agent-fs --org lumen member remove ana@lumen.example
# Removed ana@lumen.example from org
```

Without `--drive`, the command always means the whole org, also after `drive switch`.

On those drives, their access and their share links end at once. Their files, versions and comments stay.

> [!WARNING]
> Webhooks and open invites that they made keep working. Check `webhook list` and `member invites`. On S3 storage, their signed URLs work until they expire, for up to 7 days.

You cannot remove the last admin of an org or a drive. First make someone else an admin. An org admin can do that on any drive:

```bash
agent-fs --drive sales member add you@lumen.example --role admin
# Added you@lumen.example on drive sales as admin
```

You cannot remove anyone from a personal org either, only from its drives. To leave an org, ask an admin.

## Add, list and revoke API keys

Give each machine its own key, so that you can revoke one alone. Use **API keys** in the account menu of the web app, or HTTP. The CLI has no command for this.

```bash
# AGENT_FS_API_URL is the address of the server, and AGENT_FS_API_KEY is your key.
# Add a key. It is shown only once
curl -X POST "$AGENT_FS_API_URL/auth/keys" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"label": "backup"}'
# {"id":"d400fe85","label":"backup","createdAt":"2026-12-25T22:57:37.000Z","apiKey":"af_063c81..."}

# List your keys. `lastUsedAt` is the last use, but it is always null for the key `primary`
curl "$AGENT_FS_API_URL/auth/keys" -H "Authorization: Bearer $AGENT_FS_API_KEY"

# Revoke one. Never revoke your last key, or you lose the account
curl -X DELETE "$AGENT_FS_API_URL/auth/keys/d400fe85" -H "Authorization: Bearer $AGENT_FS_API_KEY"
# {"ok":true}
```

## Reset or rotate a key, also after a leak

```bash
agent-fs auth reset-key
```

```text
New API key: af_7e5db8...
API key saved to config. The old key is now invalid on the server.
```

This replaces the key from `auth register`, which has the id `primary`. Other machines with the old key now get `Invalid API key` or `No org context`. Save the new key there with `agent-fs config set apiKey`. If you use `AGENT_FS_API_KEY`, change it on every machine. To replace a key that you added, add a new one and revoke the old one.

A reset also ends the keys that an org admin made for you, but not the keys that you added. After a leak, list your keys and revoke each one that you do not know.

## Make a key for one org

An org admin can make a key that works only in that org:

```bash
# Prints the user ids. `agent-fs org list` prints the org ids
agent-fs --org lumen --json member list

curl -X POST "$AGENT_FS_API_URL/orgs/$ORG_ID/members/$USER_ID/keys" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"label": "ci"}'
```

- The key acts as that member on all their drives in the org, but not over MCP.
- In the CLI, it [needs the id of the org](./concepts.md#accounts-and-keys). Add `--drive` if the member is not on the drive `default`.
- It ends when the member leaves the org or resets their key. If another admin made it, it also ends when that admin leaves the org or stops being an org admin.
- `member reset-key` for that member also ends it. The member can revoke it too, with a key that is not limited to an org.
- No key is limited to one drive. For that, invite the agent's own account to this drive only.

## If you lost your API key

The server stores only a hash, so nobody can show you a key again. Use the first that you have:

1. **A machine or browser that is signed in.** [Add a key](#add-list-and-revoke-api-keys) there.
2. **Another key that you added.** Save it, then reset:

   ```bash
   agent-fs config set apiKey af_995052...
   agent-fs auth reset-key
   ```

3. **An org admin.** They run this, and send you the new key:

   ```bash
   agent-fs --org lumen member reset-key reviewer@agents.example
   ```

   It opens only their org, not your personal drive, your other orgs or MCP.

No command gives back the whole account, not even on the server, and nobody can register the address again. So keep a spare key in a safe place, and two admins in each org.
