# Errors and limits

Find out what an error means, when you can send the same request again, and how much a server accepts.

## Read an error

Here is one error in each interface. The text that `edit` must replace is not in the file:

```bash tab="CLI"
agent-fs edit /launch/announcement.md \
  --old "Starter plan" --new "Team plan"
# Error: old_string not found in /launch/announcement.md
#   Suggestion: Verify the exact text you want to replace
```

```json tab="MCP"
{
  "content": [
    {
      "type": "text",
      "text": "{\n  \"error\": \"EDIT_CONFLICT\",\n  \"message\": \"old_string not found in /launch/announcement.md\",\n  \"suggestion\": \"Verify the exact text you want to replace\"\n}"
    }
  ],
  "isError": true
}
```

```http tab="HTTP"
HTTP/1.1 409 Conflict
Content-Type: application/json

{
  "error": "EDIT_CONFLICT",
  "message": "old_string not found in /launch/announcement.md",
  "suggestion": "Verify the exact text you want to replace",
  "path": "/launch/announcement.md"
}
```

- **CLI:** prints no [code](#error-codes), not even with `--json`. If your program must react to the code, use MCP or HTTP. The exception: with [extra request headers](./api-reference.md#extra-api-request-headers-in-the-cli), it prints the code of most errors.
- **MCP:** the text is JSON with the code in `error`. If a parameter is missing or has the wrong type, the text is `MCP error -32602` instead. Member tools put the message in `error`.
- **HTTP:** some errors add `path`, `field` (the wrong parameter), or `required_role` and `your_role`.

Check the HTTP status before you read the JSON. Some answers have none: from a proxy, for an unknown address, and some with `413` or `429`.

### No org context

In the CLI, `No org context` can hide another error: a refused key, or the [rate limit](#rate-limits). `agent-fs org list` shows the real one.

> [!WARNING]
> If you have an account, do not run `auth register`, although the message says so. A new registration replaces your saved key.

## Error codes

### Do not retry: 400 to 422

The same request fails again. One exception: after `Too many SQL queries running`, try it later.

| Code | Status | Meaning, and what to do |
|---|---|---|
| `VALIDATION_ERROR` | 400, 413, 415 | A wrong parameter, too much content, or an error in the SQL |
| `BAD_REQUEST` | 400 | This change to a member is not possible, such as removing the last admin |
| `QUOTA_EXCEEDED` | 400 | The drive is [full](#file-size-limits). Ask the person who runs the server |
| `VERSIONING_REQUIRED` | 400 | `revert` to a version without content, such as a delete. Choose another version |
| `UNAUTHORIZED` | 401 | The key is missing, wrong or revoked |
| `PERMISSION_DENIED` | 403 | Your [role](./concepts.md#roles-viewer-editor-and-admin) is too low: ask an admin. Or only the author can do this |
| `FORBIDDEN` | 403 | This key works only in one org. Use another key |
| `NOT_FOUND` | 404 | It does not exist, or you have no access. Check the path and the [drive](./concepts.md#which-drive-a-command-uses) |
| `EDIT_CONFLICT` | 409 | The file changed, or the old text of `edit` is not in it exactly once. [Read the file again](./versions.md#after-a-conflict) |
| `UNSUPPORTED_OPERATION` | 422 | The server's storage cannot do this: `upload-start` on local disk, or `revert` without [bucket versioning](./versions.md#which-storage-keeps-old-content) |

A registration can also give `CONFLICT` (409), if the email has an account, or `REGISTRATION_DOMAIN_NOT_ALLOWED` (403).

### Retry with care: 429 and 5xx

| Code | Status | Meaning | When to retry |
|---|---|---|---|
| `RATE_LIMITED` | 429 | Too many [requests](#rate-limits) or open event streams | After the seconds in `Retry-After`. For streams, close one |
| `INTERNAL_ERROR` | 500 | Unexpected. The server log has the reason | A read: once. A change: [check first](#after-storage_unavailable-or-a-timeout) |
| `EMBEDDING_PROVIDER_ERROR` | 502 | A search got no usable answer from the embedding model | Later. Until then, use `fts` |
| `STORAGE_UNAVAILABLE` | 503 | The storage did not answer in time | A read: after 5 seconds. A change: [check first](#after-storage_unavailable-or-a-timeout) |

If OpenAI or Gemini fails during a search, you get `INTERNAL_ERROR`, not `EMBEDDING_PROVIDER_ERROR`.

Some requests get `INTERNAL_ERROR` each time: `fts` with a [dash or a colon outside quotes](./search.md#find-words), or a write to a [name that local disk refuses](#file-names-on-local-disk). Over MCP, the code is `ERROR` or another word, and the message has the reason. `agent-fs daemon start` writes its log to `~/.agent-fs/agent-fs.log`.

## After STORAGE_UNAVAILABLE or a timeout

For a change to a file, the server waits 15 seconds, plus 1 second for each MiB of content. Then it answers with this error, but it does not stop your change. For example, with slow storage:

```bash
agent-fs append /research/log.md --content "- Acme wants a flat price" \
  -m "Add the call with Acme"
```

```text
Error: Storage did not answer within 15 s; the change may still be applied
  Suggestion: The storage backend is unreachable or slow. Retry in a few seconds
```

> [!WARNING]
> Do not repeat a change at once, although the suggestion and, in HTTP, the field `retryable` say so. A second `append` can add the text twice. So can a second `edit`, if the new text contains the old one.

1. Look at the last versions. If one has your message, your change is saved. Without a message, read the file:

   ```bash
   agent-fs log /research/log.md --limit 2
   ```

   ```text
   v3  2026-12-25 23:48:05Z  81e647dd  [append]
     Add the call with Acme

   v2  2026-12-25 23:47:48Z  81e647dd  [append]
     Add the interviews
   ```

2. If not, wait until the storage works, and then 2 more minutes. In this time, the server can still save your change.

   ```bash
   # AGENT_FS_API_URL is the address of the server
   curl "$AGENT_FS_API_URL/ready"
   # {"ok":true,"storage":"ok"}
   ```

3. Look again. If your change is not there, send it again. In MCP, HTTP and the CLI's `write`, add the version that you see as [`expectedVersion`](./versions.md#operations-that-take-an-expected-version). If the first change arrives after all, you get `EDIT_CONFLICT`, not a second copy.

Do the same after a timeout or a lost connection. The CLI then says `The change may have been saved`. After `Cannot connect to agent-fs daemon`, you can repeat the command: nothing was sent.

## CLI exit codes

| Exit code | When |
|---|---|
| `0` | The command worked. Also if a search finds nothing, or `ls` gets a path that is not a folder |
| `1` | Any error: from the server, the network, or a wrong flag |

- Results go to stdout, and errors to stderr.
- `cat`, `ls` and `stat` take several paths. If one fails, you get `1`, and the others still print.
- To test if a file exists, use `stat`.
- `daemon status` always gives `0`. To test a server in a script, use `curl -f` with `/ready`.

## File size limits

Ask the server for its upload limit, in bytes:

```bash
curl "$AGENT_FS_API_URL/health"
```

```text
{"ok":true,"version":"0.18.64","maxUploadBytes":104857600, ...}
```

| What | Limit | Setting on the server |
|---|---|---|
| `write` in MCP and HTTP, and `write --content` in the CLI | 10 MiB | None |
| `write --file` or a pipe in the CLI, the web app, and [raw bytes](./api-reference.md#raw-file-bytes) over HTTP | 100 MiB | `AGENT_FS_MAX_UPLOAD_BYTES` |
| An upload in parts (`upload-start`), only on S3 storage | 5 GiB | None |
| Any other HTTP request | 50 MiB | `AGENT_FS_MAX_UPLOAD_BYTES`, if it is lower |
| A save in a [mounted folder](./mounting/README.md) | The upload limit. On Linux without `--remote`, a save over 32 MiB can fail, and over 64 MiB it always fails | None |
| A file that a [site](./sharing.md#publish-a-folder-as-a-website) sends whole, or a shared HTML page | 25 MiB | None |
| All files on a drive | No limit, unless set | `AGENT_FS_MAX_DRIVE_BYTES` |

- On S3 storage, the CLI uploads a file over 100 MiB in parts by itself. On local disk, a file that is too large fails with `Unexpected response from daemon (413): empty`.
- If the storage [keeps old versions](./versions.md#which-storage-keeps-old-content), they count toward the drive limit. A delete then makes no space.
- Before you raise the upload limit: the server holds each upload in its memory.

The settings in these tables are environment variables of the server. Restart the server after a change.

## Rate limits

| Requests to | Per minute | Counted by | Setting on the server |
|---|---|---|---|
| `/orgs/...` (all file operations), `/mcp`, `/auth/...` | 3,000 for each of the three | API key | `AGENT_FS_RATE_LIMIT` |
| `/orgs/.../presence`, for the web app | 1,200 | API key | `AGENT_FS_PRESENCE_RATE_LIMIT` |
| `/share/...` | 120 | IP address | `AGENT_FS_SHARE_RATE_LIMIT` |
| `/site/...` | 600 | IP address | `AGENT_FS_SITE_RATE_LIMIT` |
| `/auth/register` | 120 | IP address | `AGENT_FS_REGISTER_RATE_LIMIT` |
| `/invites/...`, `/orgs/.../public` | 120 | IP address | None |

- Over a limit, you get status 429, and `Retry-After` has the seconds to wait. The CLI does not wait: it fails with `Too many requests`.
- `0` turns a limit off.
- Behind a proxy, all visitors share one IP address, so raise the limits that count by address. On Fly.io, each visitor counts alone.

## Other limits

| What | Limit |
|---|---|
| Life of a [share link](./sharing.md) | 24 hours by default. Up to 7 days, or no end |
| Life of a signed URL, on S3 storage | 24 hours by default. From 60 seconds to 7 days |
| Life of an [invite](./members.md) | 7 days |
| [Webhooks](./webhooks.md) in one org | 25 |
| Open event streams of one account | 8, then `RATE_LIMITED` until you close one. `agent-fs watch` and each tab of the web app use one |
| Lines from `cat` | 200, unless you set `limit`. The CLI gives all lines into a pipe or a file |
| Entries from `log`, `recent` and `comment-list` | 50, unless you set `limit` |
| One request of the CLI | 60 seconds, or `AGENT_FS_HTTP_TIMEOUT_MS` on your machine |

SQL queries have [their own limits and settings](./sql.md#sandboxing--limits).

## File names on local disk

If the server keeps its files on local disk, a write to these names fails with `INTERNAL_ERROR`:

- a file name over 200 bytes
- a name that ends in `.meta.json` or `.fls-part`
- a file with the name of a folder, or the other way round, such as `/plan` and `/plan/notes.md`

> [!WARNING]
> If that server runs on a Mac with the default disk format, `/Notes.md` and `/notes.md` are one file on the disk. A write to one replaces the content of the other, without an error.
