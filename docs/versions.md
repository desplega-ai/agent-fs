# Versions and conflicts

See who changed a file, compare two versions, go back to one, and stop two agents from overwriting each other's work.

Each change to a file makes a new version. To compare or go back, you need [storage that keeps old content](#which-storage-keeps-old-content): local disk, or S3 storage with bucket versioning.

## See the history of a file

```bash
agent-fs log /launch/announcement.md
```

```text
v3  2026-12-25 22:31:29Z  ada825e3  [append]
  Say where to upgrade

v2  2026-12-25 22:31:29Z  6f34b0e3  [edit]
  Match the pricing notes
  {"old":"Storage is unlimited.","new":"50 GB of storage is included."}

v1  2026-12-25 22:31:29Z  ada825e3  [write]
  First draft
```

The newest version is first. Each entry has a time in UTC, an author, an operation and your message. An `edit` also records its old and new text.

- Set the message with `-m` in the CLI, or `message` in MCP and HTTP. Ask your agents to write why.
- The author is a user id. `agent-fs members` lists each id with its email. The [web app](./web-app.md) shows the name, or the email if there is no name.
- `log` returns 50 versions, or more with `--limit`.
- `agent-fs recent /launch/ --since 24h` shows the changes in a whole folder, deletes included.

Everyone on the drive can read the history. To go back, you need the [editor role](./concepts.md).

## Compare two versions

```bash
agent-fs diff /launch/announcement.md --v1 1 --v2 3
```

```diff
  # Announcing the Team plan

  Lumen now has a Team plan.
  It costs $29 per month.
- Storage is unlimited.
+ 50 GB of storage is included.
+ Available today. Upgrade from Settings.
```

`diff` shows each change in a text file with up to four unchanged lines around it. The CLI does not mark skipped lines, but `--json` has line numbers.

No command prints an old version in full. Compare it, or go back to it.

## Go back to an earlier version

```bash
agent-fs revert /launch/announcement.md --to 1
# ✓ reverted to v1 (new version: v4)

agent-fs revert /launch/announcement.md --to 3
# ✓ reverted to v3 (new version: v5)
```

`revert` copies the old content into a new version, so the later versions stay and you can go forward again. In MCP and HTTP the parameter is `version`, not `to`.

## Restore a deleted file

A delete adds an entry without content. The versions before it stay, so go back to the last one:

```bash
agent-fs rm /launch/announcement.md
# ✓ deleted /launch/announcement.md

agent-fs log /launch/announcement.md --limit 2
# v6  2026-12-25 22:31:36Z  ada825e3  [delete]
#
# v5  2026-12-25 22:31:29Z  ada825e3  [revert]
#   Reverted to version 3

agent-fs revert /launch/announcement.md --to 5
# ✓ reverted to v5 (new version: v7)
```

Do not name the delete itself: `--to 6` fails with `S3 versioning required for revert`, also on local disk. Comments and stars do not come back.

> [!WARNING]
> A delete does not erase the history. Everyone on the drive can still read old text with `log` and `diff`, and no command removes a version. Revoke any password or key that was ever in a file.

## What a move does to the history

A history belongs to a path, not to a file, so a move leaves the old versions behind. Here `/drafts/faq.md` has two versions before the move:

```bash
agent-fs mv /drafts/faq.md /launch/faq.md
# ✓ moved /drafts/faq.md -> /launch/faq.md (v1)

agent-fs log /launch/faq.md
# v1  2026-12-25 22:31:36Z  ada825e3  [write]
#   Moved from /drafts/faq.md

agent-fs log /drafts/faq.md --limit 2
# v3  2026-12-25 22:31:36Z  ada825e3  [delete]
#   Moved to /launch/faq.md
#
# v2  2026-12-25 22:31:36Z  ada825e3  [append]
#   Add the refund answer
```

- [Comments](./comments.md) stay under the old path too. Stars move with the file.
- Your own `-m` replaces the `Moved from` message, so write the old path in it.
- A move replaces a file at the new path without a question. The replaced versions stay in the history of that path.
- To undo a move, move the file back. The old path continues its history and its comments.

A copy made with `cp` does not get the history of the source either.

## Which storage keeps old content

`log` works on every storage. `diff` and `revert` also need the content of the old versions:

| Storage | Old content |
|---|---|
| Local disk | Always kept |
| S3 storage, bucket versioning on | Kept for each version saved since you turned it on |
| S3 storage, bucket versioning off | Not kept. The MinIO bucket from `agent-fs onboard` starts like this |

With bucket versioning off, `revert` fails with `UNSUPPORTED_OPERATION`, and a deleted file is gone. To turn it on, start the server with `S3_ENABLE_VERSIONING=true`. Or use the [settings of your storage](./deployment.md#s3-versioning), then restart the server.

### The warning "versions were not compared"

`diff` still answers when old content is missing, and the CLI prints this warning. In `--json`, MCP and HTTP, look at `source`:

| `source` | Meaning |
|---|---|
| `content` | Compared. An empty result means no difference. |
| `summary` | Not compared. You see only the edit that made `v2`. |
| `none` | Not compared, and nothing to show. The versions can still differ. |

## Stop two writers from overwriting each other

Without a check, the last `write` wins. Name the version that you read, and the server refuses the write if the file has changed since:

```bash tab="CLI"
agent-fs stat /launch/announcement.md
# Version: 7

agent-fs download /launch/announcement.md announcement.md

# Change announcement.md, then save it
agent-fs write /launch/announcement.md --file announcement.md \
  -m "Say who the plan is for" --expected-version 7
```

```json tab="MCP"
{ "name": "stat", "arguments": { "path": "/launch/announcement.md" } }

{ "name": "cat", "arguments": { "path": "/launch/announcement.md" } }

{
  "name": "write",
  "arguments": {
    "path": "/launch/announcement.md",
    "content": "# Announcing the Team plan\n\nLumen now has one flat plan for teams.\n",
    "message": "Say who the plan is for",
    "expectedVersion": 7
  }
}
```

```bash tab="HTTP"
# The command agent-fs drive current prints your org id and drive id
FILE="$AGENT_FS_API_URL/orgs/$ORG_ID/drives/$DRIVE_ID/files/launch/announcement.md/raw"

# Prints the headers. The version is in ETag: "7"
curl -sD - "$FILE" -H "Authorization: Bearer $AGENT_FS_API_KEY" -o announcement.md

# Change announcement.md, then save it
curl -X PUT "$FILE" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H 'If-Match: "7"' \
  -H "X-Agent-FS-Message: Say who the plan is for" \
  --data-binary @announcement.md
```

There is no lock to take. If two agents send the same number at once, only one write succeeds.

- Read the number before the content. In the other order, a save in between gives you old text with a new number, and the check passes.
- MCP tools work on your default drive. It can differ from the drive that `agent-fs drive current` shows.
- The `cat` operation in MCP and HTTP returns 200 lines unless you set `limit`. If `truncated` is true, read the rest, or your write removes it.
- Send `0` when the file must not exist yet. A deleted file counts as not there.
- With a check, a write of the same content saves nothing. A plain write makes a new version.

### Operations that take an expected version

In the CLI, only `write` has the flag. In MCP and HTTP, these operations take `expectedVersion`:

| Operation | Checks the version of |
|---|---|
| `write`, `edit`, `append`, `revert`, `rm`, `upload-finish` | The file |
| `mv` | The file that you move, not a file at the new path |
| `cp` | The file at the new path |

The server applies `edit` and `append` to the current file, so two agents that edit different lines both keep their changes.

> [!WARNING]
> The server ignores parameters that it does not know. With `expected_version`, your write has no check, and you get no error.

## After a conflict

Say another writer saved version 8 before you. Your write with `7` fails:

```text
Error: Expected version 7 but file is at version 8
  Suggestion: Re-read the file to get the current version and retry
```

Nothing was saved. The CLI exits with code 1. HTTP answers with status 409, MCP with an error, and both have the code `EDIT_CONFLICT`.

See what the other writer changed. `agent-fs log` shows their message.

```bash
agent-fs diff /launch/announcement.md --v1 7 --v2 8
```

```diff
  # Announcing the Team plan

  Lumen now has a Team plan.
- It costs $29 per month.
+ It costs $29 per month for the whole team.
  50 GB of storage is included.
  Available today. Upgrade from Settings.
```

Then read the file again, but into another local file. Your `announcement.md` has the only copy of your change, and `download` replaces a local file without a question:

```bash
agent-fs download /launch/announcement.md new.md

# Make your change in new.md, then save it
agent-fs write /launch/announcement.md --file new.md \
  -m "Say who the plan is for" --expected-version 8
```

> [!WARNING]
> Do not send your old content with the new number. The check passes, and the other change is gone.

An `edit` gives the same code when its old text is not in the file exactly once. Read the file again and send the exact text.

After a timeout, the conflict can come from your own write, which was saved without an answer to you. Check `agent-fs log` first. [Errors and limits](./errors-and-limits.md) has the other codes.

Mounted folders handle conflicts in their own way: see [macOS](./mounting/macos.md) and [Linux](./fuse-mount.md).
