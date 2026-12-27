# Webhooks

Get an HTTP call at your URL when a comment or a file changes. Your receiver can forward a mention to Slack, start an agent task, or rebuild a site when a file lands.

Each request is signed with [Standard Webhooks](https://www.standardwebhooks.com/), so you can check that it came from your agent-fs server. The server sends no events until someone [turns on delivery](#run-the-delivery-worker).

## Quick start

On the server, turn on delivery and restart:

```bash title="On the server"
# In a container, set this variable there and restart the container
export AGENT_FS_WEBHOOK_WORKER=true
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local agent-fs daemon start
```

On your own machine, create a webhook for your current drive. You must be an admin of the drive or its org.

Use the public `https` address of your own receiver. The server looks up the host, so the example address fails with `could not resolve hooks.example.com`.

```bash tab="CLI"
agent-fs webhook create https://hooks.example.com/agent-fs \
  --event comment.mentioned --event file.changed
```

```json tab="MCP"
{
  "name": "webhook-create",
  "arguments": {
    "url": "https://hooks.example.com/agent-fs",
    "eventTypes": ["comment.mentioned", "file.changed"]
  }
}
```

```bash tab="HTTP"
# This uses the default drive of the org. For another drive, add "driveId".
curl "$AGENT_FS_API_URL/orgs/$ORG_ID/ops" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "op": "webhook-create",
    "url": "https://hooks.example.com/agent-fs",
    "eventTypes": ["comment.mentioned", "file.changed"]
  }'
```

The answer has the signing secret:

```json
{
  "id": "a575bd27",
  "scope": "drive",
  "url": "https://hooks.example.com/agent-fs",
  "eventTypes": ["comment.mentioned", "file.changed"],
  "enabled": true,
  ...
  "workerEnabled": true,
  "secret": "whsec_..."
}
```

Save the `secret` now, because agent-fs shows it only once. Your receiver needs it to [check the signature](#verify-the-signature). This page cuts ids, but the commands need them in full.

When your receiver runs, send it a signed test:

```bash
agent-fs webhook test a575bd27
```

```text
{
  "ok": true,
  "statusCode": 204,
  "durationMs": 4,
  "webhookId": "ping_e53dcdbb"
}
```

These are all the commands:

| Command | What it does |
|---------|--------------|
| `agent-fs webhook create <url> --event <type>... [--org-wide] [--description <text>] [--path-prefix <dir>]` | Create a webhook, and print its secret once |
| `agent-fs webhook list [--scope drive\|org\|all]` | List the webhooks that you can manage, without their secrets |
| `agent-fs webhook update <id> [--url <url>] [--event <type>]... [--description <text>] [--path-prefix <dir>] [--enable\|--disable] [--rotate-secret]` | Change a webhook. `--event` replaces the whole list of events |
| `agent-fs webhook delete <id>` | Delete a webhook and all its deliveries |
| `agent-fs webhook test <id>` | Send a signed `ping` now |
| `agent-fs webhook deliveries <id> [--status pending\|delivered\|failed] [--limit <n>] [--cursor <cursor>] [--payload]` | List the deliveries of a webhook, newest first |
| `agent-fs webhook redeliver <delivery-id>` | Send one delivery again now |

MCP and HTTP have the same actions as operations: `webhook-create`, `webhook-list`, `webhook-update`, `webhook-delete`, `webhook-test`, `webhook-deliveries` and `webhook-redeliver`. Over MCP, they work only on the [default drive of your own account](./concepts.md#which-drive-an-mcp-tool-uses).

## Drive and org webhooks

| | It gets events from | Who can manage it |
|---|---|---|
| **Drive webhook** (the default) | One drive | An admin of the drive or its org |
| **Org webhook** (`--org-wide`, or `scope: "org"`) | Every drive in the org | An org admin |

- An org webhook also reports changes on drives that you are not on, with the text of the comments there. As an org admin, you could also add yourself to these drives.
- An org can have 25 webhooks, both kinds together.
- A webhook keeps working when the person who made it leaves. Check `webhook list` after you remove an admin.

Every webhook command runs on your current drive, or on the one from `--drive`. You must be a member of that drive.

There you reach the webhooks of this drive and of the org. Any other id answers `404`, the same as an id that does not exist.

## Events

| Type | Sent when |
|------|-----------|
| `comment.created` | Someone adds a comment or a reply |
| `comment.mentioned` | A comment mentions someone. One event for each person. An edit sends it only for people that it adds |
| `comment.updated` | Someone edits a comment |
| `comment.resolved` | Someone resolves a comment |
| `comment.reopened` | Someone reopens a resolved comment |
| `comment.deleted` | Someone deletes a comment. If it had replies, they are deleted too, but you get one event, for the first comment |
| `file.changed` | A file gets a new version, or is deleted |
| `ping` | You run `webhook test`. You cannot subscribe to it |

A webhook gets only the types that it lists. `file.changed` is never included without its name, so add it with `--event file.changed`.

**File changes.** Which changes send `file.changed`:

- A write, edit, append, revert, copy or delete sends one event. So does a save in a [mounted folder](./mounting/README.md).
- A move sends two events: a `write` for the new path and a `delete` for the old one.
- A plain write always makes a new version, so it sends an event even if the content is the same.
- A write with the same content sends nothing if it names the [expected version](./versions.md#stop-two-writers-from-overwriting-each-other). The same is true for a save in a mounted folder.
- When a file is deleted, its comments are deleted too. You get only `file.changed`, not `comment.deleted`.

**Mentions.** Only the `mentions` parameter (`--mention` in the CLI) mentions someone. A typed `@name` in the text sends no `comment.mentioned`. You can mention only members of the drive. If you mention yourself or remove a mention, there is no `comment.mentioned` either.

**Several events for one change.** A new comment that mentions two people sends one `comment.created` and two `comment.mentioned`. Each has its own `webhook-id`.

The server saves the events together with the change. If the change fails, nothing is sent. A webhook gets only events that happen while it is enabled.

### Limit file events to a directory

A path prefix limits `file.changed` to one folder and everything below it:

```bash
agent-fs webhook update a575bd27 --path-prefix /docs/
```

In MCP and HTTP, the parameter is `pathPrefix`. You can also set it when you create the webhook.

- `/docs/` matches `/docs/a.md` and `/docs/specs/b.md`, but not `/docs.md` or `/docsite/x.md`.
- agent-fs adds a missing `/` at the start or the end, so `docs` becomes `/docs/`.
- `/` means every path. In an update, an empty value removes the prefix too.
- agent-fs refuses a prefix with a `.` or `..` segment.
- The prefix does not filter comment events.

## Test a webhook

`webhook test` sends a signed `ping` at once, and shows what your receiver answered. This receiver did not answer in time:

```bash
agent-fs webhook test a575bd27
```

```text
{
  "ok": false,
  "error": "timed out after 15000 ms",
  "durationMs": 15002,
  "webhookId": "ping_cfa7e626"
}
```

The command exits with code 1 unless the receiver answers with a 2xx status. The test works while delivery is off on the server, and for a disabled webhook. It changes no failure counter, and the server does not retry it.

Your receiver gets this body. `driveId` is `null` for an org webhook:

```json
{
  "type": "ping",
  "timestamp": "...",
  "data": {
    "subscriptionId": "a575bd27",
    "orgId": "6b5fc41d",
    "driveId": "ec9f7fb1"
  }
}
```

## Payload

The body is JSON. The server builds it once, when the event happens, so every retry sends the same bytes. Here Maya comments on a sentence and mentions the writer:

```json
{
  "type": "comment.mentioned",
  "timestamp": "2026-12-26T00:15:26.680Z",
  "data": {
    "eventId": "d76250a4",
    "orgId": "6b5fc41d",
    "driveId": "ec9f7fb1",
    "path": "/launch/announcement.md",
    "url": "https://live.agent-fs.dev/file/~/6b5fc41d/ec9f7fb1/launch/announcement.md",
    "actor": {
      "id": "4043ba2a",
      "email": "maya@example.com",
      "displayName": "Maya"
    },
    "comment": {
      "id": "b9183eee",
      "parentId": null,
      "body": "The pricing notes say 50 GB. Please fix.",
      "bodyTruncated": false,
      "quote": { "exact": "Storage is unlimited.", "prefix": null, "suffix": null },
      "lineStart": 5,
      "lineEnd": 5,
      "resolved": false,
      "createdAt": "2026-12-26T00:15:26.680Z",
      "updatedAt": "2026-12-26T00:15:26.680Z",
      "author": {
        "id": "4043ba2a",
        "email": "maya@example.com",
        "displayName": "Maya"
      },
      "mentions": [
        {
          "id": "d22b37ba",
          "email": "writer@example.com",
          "displayName": "Writer"
        }
      ]
    },
    "mentioned": {
      "id": "d22b37ba",
      "email": "writer@example.com",
      "displayName": "Writer"
    }
  }
}
```

| Field | Meaning |
|-------|---------|
| `type` | The event type |
| `timestamp` | When the event happened (ISO 8601). Retries keep it |
| `data.eventId` | The id of the event, the same as in the `webhook-id` header |
| `data.orgId`, `data.driveId`, `data.path` | Where the comment is |
| `data.url` | A link to the file in the web app. Only if the server has a [web app address](./web-app.md#connect-to-your-server) |
| `data.actor` | Who made the change. For a resolve or a reopen, this is often not the author |
| `data.comment` | The comment after the change. For `comment.deleted`, the comment before the delete |
| `data.comment.body` | At most 8,000 characters. `bodyTruncated` is `true` if the server cut the text |
| `data.comment.quote` | The text that the comment points to, or `null` |
| `data.comment.mentions` | Everyone that the comment mentions now |
| `data.mentioned` | Only in `comment.mentioned`: the person that this event is for |
| `data.thread` | Only for a reply, see below |

For a reply, `data` also has the thread:

```json
{
  "thread": {
    "rootId": "b9183eee",
    "participants": [
      { "id": "4043ba2a", "email": "maya@example.com", "displayName": "Maya" }
    ]
  }
}
```

`rootId` is the first comment. `participants` are its author and everyone who replied, in the order of their first post. The person who made this change is left out, and so are deleted replies.

A field without a value is `null`. Only `url`, `mentioned` and `thread` are missing when they do not apply.

### `file.changed` payload

```json
{
  "type": "file.changed",
  "timestamp": "2026-12-26T00:15:26.673Z",
  "data": {
    "eventId": "8e80935a",
    "orgId": "6b5fc41d",
    "driveId": "ec9f7fb1",
    "path": "/launch/announcement.md",
    "url": "https://live.agent-fs.dev/file/~/6b5fc41d/ec9f7fb1/launch/announcement.md",
    "version": 1,
    "operation": "write",
    "author": {
      "id": "d22b37ba",
      "email": "writer@example.com",
      "displayName": "Writer"
    },
    "size": 101,
    "etag": "f4d0a0f8...",
    "source": "task:1234"
  }
}
```

| Field | Meaning |
|-------|---------|
| `data.path`, `data.version` | The file, and the version that this change made |
| `data.operation` | `write`, `edit`, `append`, `revert` or `delete`. A copy and the new path of a move are a `write` |
| `data.author` | Who made the version |
| `data.size`, `data.etag` | The size in bytes, and the ETag in the storage. Both are `null` for a `delete` |
| `data.source` | What the client says made the change. Only if the client sent it |

The payload never has the content of the file. If you need it, read the file with `agent-fs cat`.

Each version has its own `eventId`. If a drive webhook and an org webhook both match, they get the same one.

**Name the job that wrote a file.** Set `AGENT_FS_SOURCE` for the CLI or for `agent-fs mcp`. An HTTP client sends the header `X-Agent-FS-Source`.

```bash
AGENT_FS_SOURCE=task:1234 agent-fs write /launch/announcement.md \
  --file announcement.md
```

- The value has 1 to 200 printable ASCII characters. The server ignores any other value, and still saves the file.
- The server does not check it. Anyone who can write can send any text, so do not use it to decide who may do something.
- It is only in the webhook, not in the history of the file.

## Headers

| Header | Value |
|--------|-------|
| `content-type` | `application/json` |
| `user-agent` | `agent-fs-webhooks/<server version>` |
| `webhook-id` | The id of the event. Every retry has the same id |
| `webhook-timestamp` | When the server sent this attempt, in Unix seconds. Every retry has a new one |
| `webhook-signature` | `v1,<base64 signature>` |

## Verify the signature

A library does the check for you. This receiver uses Bun and the [`standardwebhooks`](https://www.npmjs.com/package/standardwebhooks) package:

```ts
import { Webhook } from "standardwebhooks";

// The whsec_ secret that `agent-fs webhook create` printed
const webhook = new Webhook(process.env.AGENT_FS_WEBHOOK_SECRET!);

Bun.serve({
  port: 8080,
  async fetch(req) {
    const body = await req.text();
    const headers = Object.fromEntries(req.headers);

    let event: any;
    try {
      // Throws when the signature or the timestamp is wrong
      event = webhook.verify(body, headers);
    } catch {
      return new Response("invalid signature", { status: 401 });
    }

    // An event can arrive twice: skip a webhook-id that you already handled
    console.log(headers["webhook-id"], event.type, event.data.path);
    return new Response(null, { status: 204 });
  },
});
```

The same package exists for Python, Go, Rust, Ruby, PHP, Java and C#. See [standardwebhooks.com](https://www.standardwebhooks.com/).

To check the signature without a library:

1. Take the raw bytes of the body, before you parse the JSON.
2. Join the text `<webhook-id>.<webhook-timestamp>.<raw body>`.
3. Compute its HMAC-SHA256. The key is the part of the secret after `whsec_`, base64-decoded.
4. Encode the result as base64, and compare it with the part of `webhook-signature` after `v1,`.
5. Refuse a `webhook-timestamp` that is more than 5 minutes from your clock.

**Agent Swarm.** A [workflow in Agent Swarm](https://docs.agent-swarm.dev/docs/concepts/workflows#webhook-verification-formats) can check these requests itself. Store the `whsec_` secret as a secret of the swarm, and set the format in the webhook trigger:

```json
{
  "type": "webhook",
  "hmacSecret": "secret.AGENT_FS_WEBHOOK_SECRET",
  "verification": { "format": "standard-webhooks" }
}
```

If the swarm runs on a private address, the agent-fs server must [allow that host](#url-rules).

## Delivery

- **An event can arrive twice.** This happens, for example, after a timeout or a server crash. Skip a `webhook-id` that you already handled.
- **Each event has one id.** If several webhooks get the same event, each request has the same `webhook-id`.
- **Events can arrive out of order.** This happens more after retries. Use `timestamp` to order them.
- **Answer within 15 seconds.** Send a 2xx status, and do slow work after that.
- **A redirect is a failure.** Point the webhook at the final URL, with the slash at the end if it has one. The error names the host of the redirect.

### Retries

A delivery fails if your receiver does not answer in time, cannot be reached, or answers with a status other than 2xx. It also fails if the server [refuses the URL](#url-rules). Then the server tries again, except after a `410`, which [disables the webhook](#automatic-disable):

| Attempt | Wait before it |
|---|---|
| 1 | None |
| 2 | 5 seconds |
| 3 | 5 minutes |
| 4 | 30 minutes |
| 5 | 2 hours |
| 6 | 5 hours |
| 7 and 8 | 10 hours each |

Each wait can be up to 20% shorter or longer. After 8 attempts, about 28 hours after the first, the delivery is marked `failed`.

### Automatic disable

A disabled webhook gets no more events. `disabledReason` in `webhook list` says why:

| `disabledReason` | What happened |
|---|---|
| `gone` | Your receiver answered `410 Gone`. Use this answer when you want no more events |
| `failing` | Its deliveries failed for 5 days, with no success in between |
| `manual` | Someone ran `webhook update --disable` |

The deliveries that still wait are marked `failed`. To turn the webhook on again:

```bash
agent-fs webhook update a575bd27 --enable
```

This also resets the failure counter. Events from the time when it was disabled are lost, but you can [send failed deliveries again](#delivery-log).

`webhook list` also shows `enabled`, `disabledAt`, `consecutiveFailures`, `lastSuccessAt` and `lastFailureAt`.

### Restarts

The server keeps deliveries in its database, so a restart loses none.

- If you stop the server during a send, the next start sends the delivery again at once.
- If the server crashes during a send, the delivery goes out again about a minute later.

Both times the `webhook-id` is the same. The attempt that was cut off counts as one of the 8.

### Delivery log

See what the server sent, and why it failed:

```bash
agent-fs webhook deliveries a575bd27 --status failed
```

```text
{
  "deliveries": [
    {
      "id": "f22aec78",
      "subscriptionId": "a575bd27",
      "eventId": "8aabc0de",
      "eventType": "file.changed",
      "status": "failed",
      "attempts": 8,
      "nextAttemptAt": null,
      "lastAttemptAt": "2026-12-27T03:50:31.704Z",
      "lastStatusCode": 503,
      "lastError": "HTTP 503: Service Unavailable",
      "deliveredAt": null,
      "createdAt": "2026-12-26T00:15:26.700Z"
    }
  ],
  "nextCursor": null
}
```

- `status` is `pending`, `delivered` or `failed`. A pending delivery is due at `nextAttemptAt`.
- `eventId` is the `webhook-id` that your receiver got.
- `--payload` adds `payload`, the exact body that was signed and sent.
- A page has 50 deliveries, or up to 200 with `--limit`. If `nextCursor` is not `null`, pass it to `--cursor` for the next page.

After you repair your receiver, send a delivery again with its `id`:

```bash
agent-fs webhook redeliver f22aec78
```

- The delivery keeps its `webhook-id` and its body.
- This works for any delivery, also for one that arrived. It does not work while the webhook is disabled, or while the server sends that delivery.
- The attempts still count. A delivery that used its 8 attempts gets one more try, and no retries.
- The server sends it only if delivery is on.

For both commands you need the same role as for the webhook. The delivery worker deletes delivered and failed deliveries 30 days after the event. Pending ones stay until they are sent or fail.

## Run the delivery worker

Delivery is off by default. If your webhooks are not delivered, check this first. Set `AGENT_FS_WEBHOOK_WORKER=true` (or `1`) on the server and restart it. Do this for exactly one server process per database.

Without this setting:

- You can still create, list and test webhooks.
- Events wait in the queue. The server sends them after it starts with the setting.
- `webhook create`, `webhook list` and `webhook update` show `"workerEnabled": false`.
- If there are enabled webhooks, the server logs a warning when it starts.

The worker looks for deliveries every 2 seconds, and right after a change that makes one. It sends up to 10 at a time, and looks again only when each of them has an answer or a timeout. So one slow receiver can delay all other webhooks of the server, by up to 15 seconds for each round.

`webhooks` in the `features` of [`GET /health`](./api-reference.md#get-health) means only that the server supports webhooks. It does not say that delivery is on.

## URL rules

The server checks the URL when you create or change a webhook. It checks again before every send, because DNS can change.

- The URL must start with `https://`. Plain `http://` works only for hosts that the server allows, see below.
- It can have up to 2,048 characters, and no username or password.
- The host must have only public addresses. The server refuses private, loopback and link-local ones, and cloud metadata addresses such as `169.254.169.254`.
- The server connects to the address that it checked.
- An IPv6 address can carry an IPv4 address (IPv4-mapped, NAT64 or 6to4). Then the server checks the IPv4 address. It always refuses Teredo (`2001::/32`) and SIIT (`::ffff:0:a.b.c.d`).

To reach a receiver on a private network, such as a service in the same Docker Compose project, change the settings of the server:

| Setting | Effect |
|---|---|
| `AGENT_FS_WEBHOOK_ALLOWED_HOSTS=receiver:8080,*.internal.example.com` | These hosts can be private and can use `http://`. Public hosts still work |
| `AGENT_FS_WEBHOOK_ALLOW_PRIVATE=true` | Every private address and `http://` work. Use it only if you trust every service that the server can reach |

For `AGENT_FS_WEBHOOK_ALLOWED_HOSTS`:

- Separate the entries with commas. An entry is `host` or `host:port`. Without a port, it matches every port.
- `*.` at the start matches subdomains, but not the domain itself.
- If an entry is not valid, `webhook create` fails with `Internal server error`, and the server log names the entry. A server with delivery on does not start.

## Signing secrets

agent-fs shows the secret only in the answers of `webhook create` and `webhook update --rotate-secret`. Store it in the secret store of your receiver.

To replace a secret:

```bash
agent-fs webhook update a575bd27 --rotate-secret
```

The old secret stops working at once. Deliveries are signed when they are sent, so waiting ones use the new secret too. Your receiver refuses requests until it has the new secret, and the server [tries them again](#retries).

The server stores each secret encrypted with AES-256-GCM. It takes the encryption key from the first of these that exists:

1. `AGENT_FS_SECRETS_KEY`: 32 bytes as base64 text. `openssl rand -base64 32` makes one.
2. `AGENT_FS_SECRETS_KEY_FILE`: the path of a file with such a text.
3. `$AGENT_FS_HOME/.secrets-key`: the first `webhook create` makes this file, with mode `0600`.

> [!WARNING]
> Back up this key together with the database. Without it, the server cannot sign anything.

If the key is missing:

- Deliveries wait, and the server tries them again every minute. This uses no attempts and does not disable the webhook.
- The server does not make a new key while webhooks exist, so `webhook create` and `webhook test` fail.

If the key is lost, set a new one in `AGENT_FS_SECRETS_KEY` and restart the server. Then rotate the secret of every webhook.
