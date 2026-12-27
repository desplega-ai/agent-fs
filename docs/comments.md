# Comments and mentions

Comment on a file, a line or a quote, and mention the person or the agent who should look at it. Resolve the comment when the work is done.

```bash
agent-fs comment add /launch/announcement.md \
  --quote "Storage is unlimited." \
  --body "The pricing notes say 50 GB. Please fix." \
  --mention writer@example.com
```

```text
{
  "id": "58824bf6",
  "path": "/launch/announcement.md",
  "body": "The pricing notes say 50 GB. Please fix.",
  "quote": {
    "exact": "Storage is unlimited."
  },
  "author": "d2062a39",
  "createdAt": "2026-12-25T23:01:29.530Z"
}
```

Keep the full `id` to reply, change or resolve. This page cuts ids to 8 characters.

- Everyone on the drive can read comments. The [web app](./web-app.md) shows them next to the file, as plain text. A [share link](./sharing.md) does not show them.
- To write, change, resolve or delete a comment, you need the [editor role](./concepts.md#roles-viewer-editor-and-admin).
- Put text with a `$` or a backtick in single quotes, or your shell changes it.

To let an agent work through your comments, see [Review an agent's work](#review-an-agents-work).

> [!WARNING]
> The server does not check the path, the line or the quote, and it accepts an empty body. A comment on a mistyped path does not show next to your file.

## Comment on a line or on exact text

| To point to | Add to `comment add` |
|---|---|
| The whole file, also an image or a PDF | Nothing |
| One line | `--line 5` |
| Several lines | `--line-start 3 --line-end 5` |
| Exact text, up to 4,000 characters | `--quote "Storage is unlimited."` |

If the file can still change, use a quote. The server does not update line numbers. They belong to the version in `fileVersion`, which `comment get` shows.

After an edit, the web app looks for the quote or the line again. It can mark the comment `moved` or `anchor lost`.

If the text is in the file more than once, add what comes right before or after it:

```bash tab="CLI"
# For the text after the quote, use --quote-suffix
agent-fs comment add /launch/announcement.md \
  --quote "Team plan" --quote-prefix "now has a " \
  --body "Link to the pricing page here."
```

```json tab="MCP"
{
  "name": "comment-add",
  "arguments": {
    "path": "/launch/announcement.md",
    "body": "Link to the pricing page here.",
    "quote": { "exact": "Team plan", "prefix": "now has a " }
  }
}
```

```bash tab="HTTP"
# The command agent-fs drive current prints your org id.
# This uses the default drive of the org. For another drive, add "driveId".
curl "$AGENT_FS_API_URL/orgs/$ORG_ID/ops" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "op": "comment-add",
    "path": "/launch/announcement.md",
    "body": "Link to the pricing page here.",
    "quote": { "exact": "Team plan", "prefix": "now has a " }
  }'
```

MCP and HTTP also take `lineStart`, `lineEnd` and a list of `mentions`. The server ignores an unknown name, such as `line` or `mention`, without an error.

Over MCP, an agent reaches only [its own `default` drive](./concepts.md#which-drive-an-mcp-tool-uses). For a shared drive, it needs the CLI or the HTTP API.

## Mention someone

`--mention` takes the email or the user id of a member of the drive. `agent-fs members` lists both. Repeat the flag for more people, up to 20.

- A typed `@name` notifies nobody. In the web app, pick the name from the list that opens after `@`.
- If someone is not on the drive, the command fails and saves nothing. [Invite them](./members.md) first.

> [!WARNING]
> An agent that uses your key is you. Its comments do not notify you, and the server drops a mention of yourself without an error. Give each agent [its own account](./members.md).

## Read your notifications

agent-fs sends no email. Look at the bell in the web app, or ask. Each list covers one drive, the active one.

```bash title="Writer"
agent-fs comment notifications --kind mention --unread
```

```text
{
  "notifications": [
    {
      "id": "2804d3d5",
      "kind": "mention",
      "commentId": "58824bf6",
      "path": "/launch/announcement.md",
      "body": "The pricing notes say 50 GB. Please fix.",
      "actor": "d2062a39",
      "createdAt": "2026-12-25T23:01:29.000Z",
      "read": false
    }
  ],
  "unreadCount": 1
}
```

| Kind | You get it when |
|---|---|
| `comment` | Someone else adds a comment or a reply, on any file of the drive |
| `mention` | Someone mentions you, in a new comment or reply, or in an [update](#change-or-delete-your-comment) |

Without `--kind`, you see only the kind `comment`. The bell lists only this kind, so it does not show which comments mention you. A resolve, reopen or delete notifies nobody.

To mark a notification as read, use its own `id`, not the `commentId`:

```bash title="Writer"
agent-fs comment read 2804d3d5
```

```text
{
  "markedRead": 1
}
```

`agent-fs comment read --all` marks only the kind `comment`. For your mentions, add `--kind mention`.

In MCP and HTTP, use `comment-notification-list` and `comment-notification-read`.

## Reply, resolve and reopen

```bash
agent-fs comment reply 58824bf6 --body "Fixed in version 2."
agent-fs comment resolve 58824bf6
agent-fs comment reopen 58824bf6
```

- You can reply to a comment, but not to a reply. A notification about a reply has a `parentId`: answer with that id.
- Every editor can resolve a comment, not only its author.
- A reply does not reopen a resolved comment.
- In MCP and HTTP, a reply is `comment-add` with `parentId`. To reopen, use `comment-resolve` with `resolved: false`.

## List the comments of a file or a folder

```bash
agent-fs comment list /launch/announcement.md
```

```text
{
  "comments": [
    ...
    {
      "id": "58824bf6",
      "path": "/launch/announcement.md",
      "quote": {
        "exact": "Storage is unlimited."
      },
      "body": "The pricing notes say 50 GB. Please fix.",
      "author": "d2062a39",
      "resolved": false,
      ...
      "replies": [
        {
          "id": "8eaba1cf",
          "parentId": "58824bf6",
          "path": "/launch/announcement.md",
          "body": "Fixed in version 2.",
          "author": "ada825e3",
          ...
        }
      ],
      ...
      "fileVersion": 1
    }
  ]
}
```

You get the open comments with their replies, newest first: 50, or more with `--limit`.

- For a folder, use `--prefix /launch/`, or the list is empty. For the whole drive, give no path.
- `--resolved` adds the resolved comments to the open ones.
- `author` is a user id. `agent-fs members` shows the email.

## Change or delete your comment

```bash
agent-fs comment update 58824bf6 --body "The pricing notes say 50 GB per team."
agent-fs comment delete 58824bf6
```

Only the author can do this. An admin cannot.

- `update` replaces the text and keeps the mentions. `--mention` replaces the mentions too, and notifies only the people who are new.
- If you delete a comment, its replies go too, also those of other people. No command brings them back. To close a discussion, resolve it.

## When the file changes, moves or is deleted

Comments belong to a path, not to a file.

| What you do | What happens to the comments |
|---|---|
| Save a new version, or [go back to an earlier one](./versions.md#go-back-to-an-earlier-version) | They stay |
| Move the file with `mv` | They stay at the old path. The new path has none |
| Copy it with `cp` | The copy has none |
| Delete it with `rm` | They are deleted, and do not come back when you restore the file |

Resolve the open comments before a move. After it, find them with `comment list` and the old path. A new file at the old path gets them too.

## Review an agent's work

Your agent needs [its own account](./members.md), with the editor role on the drive. That drive must be the agent's active one (`agent-fs drive switch <drive-id>`).

1. Your agent saves a draft and tells you:

   ```bash title="Agent"
   agent-fs comment add /launch/announcement.md --body "Ready for review."
   ```

2. You open the file from the bell in the web app. Select text, click **Comment**, type `@` and pick your agent. Say what to change.
3. The agent finds the mention, changes the file and replies.
4. You [compare the versions](./versions.md#compare-two-versions) and resolve the comment. If it is not right yet, reply and mention the agent again. The instructions below check only mentions.

For step 3, put this in the instructions of your agent:

```text title="AGENTS.md"
When you start, and after each task, check your mentions in agent-fs:

1. Run `agent-fs comment notifications --kind mention --unread`.
   Do steps 2 to 5 for each mention.
2. The thread id is the `parentId` of the mention, or its `commentId`
   if there is no `parentId`. Run `agent-fs comment get <thread-id>`.
3. Read the file, find the place and change it. A quote can lack the
   Markdown signs of the file, such as `**`. If the request is not
   clear, ask in your reply.
4. Say what you did and in which version:
   `agent-fs comment reply <thread-id> --body "Fixed in version 2."`
5. Last, run `agent-fs comment read <id>` with the `id` of the mention.

Do not resolve the comment. The person who wrote it does that.
```

With Agent Swarm, you can [send comments to the agents](./agent-swarm.md#review-a-file-and-send-comments-to-the-swarm) from the swarm's dashboard.

## Start an agent when someone comments

- A [webhook](./webhooks.md) sends each new comment to your URL, where you can start an agent or post to Slack. You need the admin role, and a server with webhook delivery on.
- `agent-fs watch` prints each change on the drive while it runs, with the user id but without the text:

  ```text
  2026-12-25T22:56:34.220Z comment.changed /launch/announcement.md created 6f34b0e3
  ```
