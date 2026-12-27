# API Reference

Call the agent-fs HTTP API from your own code: get a key, read and write files, share them, and manage orgs, drives and people.

Most file operations go through one endpoint, [`POST /orgs/{orgId}/ops`](#post-orgsorgidops). To upload or download a file byte for byte, use [raw file bytes](#raw-file-bytes).

## Base URL

A server on your own machine listens on this address:

```text
http://localhost:7433
```

For another server, ask the person who runs it. The examples on this page read the address from a variable:

```bash
export AGENT_FS_API_URL=http://localhost:7433
```

## Authentication

Send an API key as a Bearer token with each request:

```http
Authorization: Bearer <api-key>
```

To get a key, register an email address:

```bash
curl -X POST "$AGENT_FS_API_URL/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"email": "you@example.com"}'
```

```json
{"apiKey":"af_8e71e1...","userId":"80352d87","orgId":"26849031"}
```

Save the key now: the server shows it only once. This page cuts keys and ids, but your requests need them in full.

Then send a first request with the key. This one saves a file:

```bash
export AGENT_FS_API_KEY=af_8e71e1...
export ORG_ID=26849031

curl -X POST "$AGENT_FS_API_URL/orgs/$ORG_ID/ops" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "op": "write",
    "path": "/launch/announcement.md",
    "content": "# Announcing the Team plan\n"
  }'
```

```json
{
  "version": 1,
  "path": "/launch/announcement.md",
  "size": 27,
  "contentHash": "1e26d8fd...",
  "deduped": false
}
```

The CLI reads `AGENT_FS_API_URL` and `AGENT_FS_API_KEY` too. They win over its saved settings.

These routes need no key:

- `/health` and `/ready`
- `POST /auth/register`
- `GET /invites/{token}` and `GET /orgs/{orgId}/public`
- `/share/...` and `/site/...`, where the token in the address is the credential

Without a valid key, every other address answers `401`, also one that does not exist.

## Endpoints

An error has a status, and in most cases a JSON body with a code. [Errors and limits](./errors-and-limits.md) lists the codes, the [rate limits](./errors-and-limits.md#rate-limits) and the [size limits](./errors-and-limits.md#file-size-limits).

### `GET /health`

Check that the server runs. No key needed.

```bash
curl "$AGENT_FS_API_URL/health"
```

```json
{"ok":true,"version":"0.18.64","maxUploadBytes":104857600,
 "features":["share-links", ...]}
```

`maxUploadBytes` is the size limit for [raw file bytes](#raw-file-bytes). `features` lists what this server supports. Check it before you depend on one of these, because an older server can lack it:

| Feature | What the server supports |
|---|---|
| `share-links`, `share-list` | [Share links](#share-links-are-bearer-secrets), and a list of them |
| `share-no-expiry` | Share links that never expire |
| `share-passwords` | Share links with a password |
| `html-sites`, `html-comments` | Folders shared as a site, and comments on HTML pages |
| `comment-path-prefix`, `comment-mentions` | `pathPrefix` in `comment-list`, and `mentions` in a comment |
| `drive-members`, `favorites`, `webhooks` | The [operations](#operations) with these names |
| `drive-invites`, `pending-invites` | Invites to chosen drives, and invites that the person must accept |
| `change-stream`, `presence` | The [event stream and presence](#orgs-drives-and-members) of a drive |
| `org-swarm-url` | The [org swarm URL](#org-swarm-url) |

### `GET /ready`

Check that the server and its storage answer. No key needed. In Kubernetes, use `/health` as the liveness probe and `/ready` as the readiness probe. The readiness probe decides if the server gets traffic.

| Storage | Status | Body |
|---|---|---|
| Works | `200` | `{"ok":true,"storage":"ok"}` |
| Does not answer | `503` | `{"ok":false,"storage":"unavailable"}` |

The server keeps this result for 5 seconds.

While the storage is down, requests that need it fail with status `503`, the code `STORAGE_UNAVAILABLE` and a `Retry-After` header. The server waits 15 seconds for the storage, plus 1 second for each MiB of content. If the server itself was busy in that time, it waits up to 30 seconds longer.

> [!WARNING]
> The server does not cancel a change that fails like this. The change can still be saved, so [check before you send it again](./errors-and-limits.md#after-storage_unavailable-or-a-timeout).

### `POST /auth/register`

Make an account for a person or an agent. [Authentication](#authentication) has an example. The answer has three fields:

| Field | Meaning |
|---|---|
| `apiKey` | The primary [key](#api-keys) of the account, shown only this once |
| `userId` | The id of the account |
| `orgId` | The id of its personal org. For the id of the drive in it, call [`GET /auth/me`](#get-authme) |

| Status | Code | When |
|---|---|---|
| `400` | `VALIDATION_ERROR` | The body has no email |
| `403` | `REGISTRATION_DOMAIN_NOT_ALLOWED` | The server does not accept this email domain |
| `409` | `CONFLICT` | The email already has an account |

Everyone who can reach the server can register. To allow only some email domains, set `AGENT_FS_REGISTER_ALLOWED_DOMAINS` on the server, for example to `acme.com,acme.io`:

- The part after the last `@` must be one of these domains, in any letter case. A subdomain is another domain.
- An email without a domain gets `400 VALIDATION_ERROR`.

**If you lose the key.** Nobody can show it to you again.

- With another key that you added, `POST /auth/reset-key` makes a new primary key. So make a second key now, with [`POST /auth/keys`](#api-keys), and keep it in a safe place.
- An org admin can give you only a key for their org (`agent-fs member reset-key <email>`). It does not open your personal drive or your other orgs.
- If you lose every key that you made yourself, the API cannot give you a new one for the whole account.

[Invite people and agents](./members.md#if-you-lost-your-api-key) has the steps.

### API keys

An account can have several keys at once:

| Key | Who makes it | Where it works |
|---|---|---|
| Primary | You, when you register or reset | Everywhere |
| Added | You, with `POST /auth/keys` | Everywhere |
| For one org | An admin of that org | Only in that org |

The server stores only a SHA-256 hash of each key. So it shows a key once, when it is made.

For your own keys:

| Request | Body | Answer |
|---|---|---|
| `POST /auth/keys` | `{"label":"laptop"}` | `201` with `id`, `label`, `createdAt`, `apiKey` |
| `GET /auth/keys` | none | `{"keys":[...]}` |
| `DELETE /auth/keys/{keyId}` | none | `{"ok":true}` |
| `POST /auth/reset-key` | none | `{"apiKey":"af_..."}` |

For an org admin, to give a member a key for this org:

| Request | Body | Answer |
|---|---|---|
| `POST /orgs/{orgId}/members/{userId}/keys` | `{"label":"ci"}` | `201` with `id`, `label`, `createdAt`, `apiKey`, `userId`, `orgId` |
| `POST /orgs/{orgId}/members/{userId}/reset-key` | none | `apiKey`, `userId`, `email`, `keyId`, `orgId` |

A label has 1 to 100 characters:

```bash
curl -X POST "$AGENT_FS_API_URL/auth/keys" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"label": "laptop"}'
```

```json
{"id":"b78a23a5","label":"laptop",
 "createdAt":"2026-12-26T00:00:33.000Z","apiKey":"af_..."}
```

**List keys.** `GET /auth/keys` returns the active keys, the primary key first. It never returns a key itself or its hash.

| Field | Meaning |
|---|---|
| `id`, `label` | The primary key has the id `primary` |
| `createdAt`, `lastUsedAt` | Always `null` for the primary key. `lastUsedAt` changes at most once a minute |
| `primary` | `true` for the primary key |
| `orgId` | The org that the key is limited to, or `null` |
| `createdByUserId` | Who made the key: you, or an org admin |
| `current` | `true` for the key that you used for this request |

**Revoke a key.** You can revoke any of your keys, also the one that you use for the request. If you revoke the last one, you lock yourself out. An id that is unknown, revoked or not yours gets `404`.

**Reset the primary key.** `POST /auth/reset-key` makes a new primary key, and the old one stops working at once. In the CLI, this is `agent-fs auth reset-key`. It also ends every key that an org admin made for you. Keys that you added keep working.

**Keys for one org.** An org admin can add such a key without a change to the member's other keys. The key acts as the member, with the roles that the member has now.

- It works on `/orgs/{orgId}` and the routes below it. [`GET /auth/me`](#get-authme) answers too, with less.
- All other routes answer `403`: the rest of `/auth`, `/mcp`, `/invites`, other orgs and the list of orgs. It cannot reset keys, and a [local mount](./mounting/README.md) refuses it.
- It ends when the member leaves the org or resets their primary key.
- If another admin made it, it also ends when that admin leaves the org, or is no longer an admin there.

**Reset the key of a member.** An admin's `reset-key` makes a new key for this org, and ends the member's other keys for this org. The member's own keys keep working. With your own `userId`, the route resets your primary key instead, and answers only `apiKey`, `userId` and `email`.

For both admin routes, members who are not admins get `403`. If the `userId` is not a member of the org, you get `404`.

### `GET /auth/me`

See which account a key belongs to, and its default org and drive:

```bash
curl "$AGENT_FS_API_URL/auth/me" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY"
```

```json
{"userId":"80352d87","email":"you@example.com","displayName":null,
 "defaultOrgId":"26849031","defaultDriveId":"202c0290","scopedOrgId":null}
```

A [key for one org](#api-keys) gets only `userId`, `email`, `displayName` and `scopedOrgId`, the id of that org. No other `/auth` route accepts such a key.

To read or change the name that others see, use `/auth/profile`:

```bash
curl -X PATCH "$AGENT_FS_API_URL/auth/profile" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"displayName": "Maya"}'
```

```json
{"userId":"80352d87","email":"you@example.com","displayName":"Maya"}
```

A name has 1 to 100 characters. Send `null` to remove it.

### Org swarm URL

An org can name the Agent Swarm dashboard that it trusts for sign-in. Someone without a key who opens a file link can then sign in to the [web app](./web-app.md) with the swarm:

1. The link is `/file/~/<orgId>/<driveId>/<path>?apiUrl=<this server>`. The web app shows a **Continue with** link that names the host of the swarm.
2. It opens `<swarmUrl>/fs/continue?return_to=<address in the web app>`. That address carries `handoff=<nonce>`, a value that works once. The browser stores it for 10 minutes, together with the server.
3. The swarm makes a key for the signed-in user. It sends the browser back to `return_to`, with `#key=<af_...>&apiUrl=<this server>` at the end.
4. The web app removes this end from the address bar before it sends any request. It saves the key and opens the file only if the nonce and the server match. Otherwise it ignores the key.

If an org has no swarm URL, the web app offers the hosted swarm, `https://app.agent-swarm.dev`. An org admin can also change the URL in the web app, on the Members page.

| Request | Who | Answer |
|---|---|---|
| `PATCH /orgs/{orgId}` | Org admins | `id`, `name`, `isPersonal`, `swarmUrl` |
| `GET /orgs/{orgId}` | Org members | The same, and `role`, your own role |
| `GET /orgs/{orgId}/public` | Anyone, without a key | `swarmUrl` |

- `PATCH` takes `{"swarmUrl":"https://swarm.example.com"}`, or `{"swarmUrl":null}` to remove the URL.
- `swarmUrl` must be a full `http` or `https` address, up to 2,048 characters, without credentials, query or fragment. The server drops a slash at the end.
- Anything else gets `400 VALIDATION_ERROR` with the field `swarmUrl`.
- `PATCH` answers `403` to members who are not admins, and `404` to everyone outside the org.
- The same value again changes nothing, so a swarm can send it at every start.
- `/public` returns nothing else about the org. For an org that does not exist, it answers `{"swarmUrl":null}` too.

### Orgs, drives and members

Every account can list its orgs (organizations) and create a new one:

| Request | Body | Answer |
|---|---|---|
| `GET /orgs` | none | `{"orgs":[...]}` with your `role` in each |
| `POST /orgs` | `{"name":"acme"}` | `201` with the new org. You are its admin |

An org admin manages the drives, the invites and the members of the org:

| Request | Body | Answer |
|---|---|---|
| `POST /orgs/{orgId}/drives` | `{"name":"notes"}` | `201` with the new drive. You are its admin |
| `POST /orgs/{orgId}/members/invite` | `email`, `role`, `drives` | See the example below |
| `GET /orgs/{orgId}/invites` | none | `{"invites":[...]}` |
| `DELETE /orgs/{orgId}/invites/{inviteId}` | none | `{"ok":true}` |
| `GET /orgs/{orgId}/members` | none | `{"members":[...]}` |
| `PATCH /orgs/{orgId}/members/{userId}` | `{"role":"editor"}` | `{"ok":true}` |
| `DELETE /orgs/{orgId}/members/{userId}` | none | `{"ok":true}` |

An admin of a drive, or of the org that owns it, manages the members of the drive:

| Request below `/orgs/{orgId}/drives/{driveId}` | Body | Answer |
|---|---|---|
| `GET /members` | none | `{"members":[...]}` |
| `POST /members` | `role`, and `email` or `userId` | `201`, or `200` if they were a member already |
| `PATCH /members/{userId}` | `{"role":"viewer"}` | `{"ok":true}` |
| `DELETE /members/{userId}` | none | `{"ok":true}` |

Someone with an invite can look at it and accept it:

| Request | Who | Answer |
|---|---|---|
| `GET /invites/{token}` | Anyone, without a key | A preview, while the invite is open |
| `POST /invites/{token}/accept` | The invited account | `{"ok":true,...}` with the org and the drives |

- A role is `viewer`, `editor` or `admin`. A role in the org does not change the roles on its drives. See [Orgs, drives and roles](./concepts.md).
- You cannot remove or demote the last admin of an org or a drive, and you cannot remove anyone from a personal org. You get `400 BAD_REQUEST`.

This invite gives the role `viewer` in the org and `editor` on one drive:

```bash
curl -X POST "$AGENT_FS_API_URL/orgs/$ORG_ID/members/invite" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "email": "writer@example.com",
    "role": "viewer",
    "drives": [{ "driveId": "642da69b", "role": "editor" }]
  }'
```

```json
{"ok":true,"status":"pending","inviteId":"debb81e8","email":"writer@example.com",
 "token":"oaMGBH...","expiresAt":"2027-01-02T00:00:48.977Z",
 "drives":[{"driveId":"642da69b","role":"editor"}]}
```

- Each entry of `drives` needs a `driveId` and a `role`. Without `drives`, the person gets the default drive with the org role. With `[]`, they get no drive.
- `"status":"pending"` means that the person must accept. agent-fs sends no email, so pass on the `token`. If the server has a [web app address](./web-app.md#connect-to-your-server), the answer also has a link, `acceptUrl`.
- `"status":"added"` means that the person is in the org already. The roles count at once. An invite can raise a role, but never lowers it.

Two more routes serve the web app and `agent-fs watch`, for members of the drive. The [OpenAPI file](./openapi.json) describes them:

- `GET /orgs/{orgId}/drives/{driveId}/events` streams each change of a file or a comment.
- `/orgs/{orgId}/drives/{driveId}/presence` tells who looks at which file.

### `GET /orgs/{orgId}/drives`

List the drives of an org where you are a member:

```bash
curl "$AGENT_FS_API_URL/orgs/$ORG_ID/drives" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY"
```

```json
{"drives":[
 {"id":"3ef598f0","name":"default","isDefault":true,"fileCountLowerBound":0},
 {"id":"642da69b","name":"notes","isDefault":false,"fileCountLowerBound":5}]}
```

`fileCountLowerBound` tells you if a drive is empty or in use, without a slow count:

- `0` to `4` is the exact number of files, also in subfolders. `5` means five or more.
- Deleted files do not count. Objects that another program put into the storage do not count either.
- Older servers leave the field out.

`?scope=manageable` lists the drives whose members you can manage. For an org admin, that is every drive of the org. Each entry has `myRole`, your role on the drive or `null`, and no `fileCountLowerBound`.

### `ALL /mcp`

The MCP endpoint, over Streamable HTTP. An MCP client that supports HTTP can connect here with your API key, without an install. For other clients, `agent-fs mcp` passes the messages on: see [MCP setup](./mcp-setup.md).

To test the endpoint, send a JSON-RPC request:

```bash
curl -X POST "$AGENT_FS_API_URL/mcp" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-03-26",
      "capabilities": {},
      "clientInfo": { "name": "test", "version": "1.0" }
    }
  }'
```

```json
{"result":{"protocolVersion":"2025-03-26",
 "capabilities":{"tools":{"listChanged":true}},
 "serverInfo":{"name":"agent-fs","version":"0.18.64"}},"jsonrpc":"2.0","id":1}
```

- `Accept` must name both types, or you get `406`.
- There is no session. The server answers each request on its own.
- The tools always use the [default drive of your own account](./concepts.md#which-drive-an-mcp-tool-uses).

### `POST /orgs/{orgId}/ops`

Run an operation, such as `cat`, `search` or `comment-add`. Put its name in `op`, next to its parameters:

```bash
curl -X POST "$AGENT_FS_API_URL/orgs/$ORG_ID/ops" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"op": "stat", "path": "/launch/announcement.md"}'
```

```json
{
  "path": "/launch/announcement.md",
  "size": 27,
  "contentType": "text/markdown",
  "author": "80352d87",
  "currentVersion": 1,
  "createdAt": "2026-12-26T00:01:02.000Z",
  ...
}
```

- `driveId` in the body chooses the drive. Without it, the server uses the default drive of the org.
- The drive must be in this org. For a drive of another org, you get the same `404 NOT_FOUND` as for a drive that does not exist.
- You need a [role on the drive](#access-control).

> [!WARNING]
> The server ignores a parameter that it does not know, without an error. With `expected_version` instead of `expectedVersion`, a write has no version check.

[Operations](https://agent-fs.dev/docs/operations) shows every operation with its parameters and an example. For your tools, there is an OpenAPI 3.1 file:

- [`docs/openapi.json`](./openapi.json) in the repository
- `GET /docs/openapi.json` on your server, for the version that it runs (needs a key)

You can import the file into [Swagger Editor](https://editor.swagger.io) or [Scalar](https://scalar.com).

The file has the operations, accounts and keys, share links, the event stream and presence. It does not have `/ready`, `/mcp` and [raw file bytes](#raw-file-bytes). It also lacks most of the routes for [orgs, drives, members and invites](#orgs-drives-and-members). For those, use this page.

### Raw file bytes

Upload or download a file with its bytes unchanged, for example an image or a PDF:

```bash
# The defaultDriveId from GET /auth/me
DRIVE_ID=202c0290
FILE="$AGENT_FS_API_URL/orgs/$ORG_ID/drives/$DRIVE_ID/files/assets/logo.png/raw"

curl -X PUT "$FILE" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @logo.png
```

```json
{"version":1,"path":"/assets/logo.png","size":18,
 "contentHash":"4eaad8ed...","deduped":false}
```

```bash
curl "$FILE" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -o logo.png
```

- An upload needs the `editor` role, or you get `403 PERMISSION_DENIED`. A download needs `viewer`.
- The drive must be in the org, or you get `404`.
- Percent-encode special characters in the path, such as a space, `#` or `?`.
- The file type comes from the file name, not from `Content-Type`. The type `application/json` gets `415`, so send a JSON file as `application/octet-stream` too.
- An upload over `maxUploadBytes` gets `413`. On S3 storage, `upload-start` takes files up to 5 GiB.
- The server adds the text of text files, HTML pages and PDF files to [search](./search.md#what-is-indexed).

**Upload only if nobody changed the file.** If the check fails, you get `409 EDIT_CONFLICT`:

```bash
# Create the file, but never replace one
curl -X PUT "$FILE" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "If-None-Match: *" \
  --data-binary @logo.png

# Replace version 1, but no later version
curl -X PUT "$FILE" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H 'If-Match: "1"' \
  -H "X-Agent-FS-Message: Larger logo" \
  --data-binary @logo.png
```

| Request header | Meaning |
|---|---|
| `If-None-Match: *` | The file must not exist |
| `If-Match: "1"` | The file must still be at this version |
| `X-Agent-FS-Message` | The message for the [version history](./versions.md) |
| `X-Agent-FS-Message-Encoding: percent` | The message is percent-encoded. Use this for characters outside Latin-1 |
| `X-Agent-FS-Source` | The [source](./webhooks.md#filechanged-payload) in `file.changed` webhooks |

| Response header | Meaning |
|---|---|
| `ETag`, `X-Agent-FS-Version` | The version, for example `"1"` and `1`. Send it back in `If-Match` |
| `X-Agent-FS-Content-Hash` | The SHA-256 hash of the content |
| `X-Agent-FS-Deduped` | Only for uploads. `1` means that you sent `If-Match` with the same content, so there is no new version |

**Download a part of a file.** Send one `Range`:

| Request | Answer |
|---|---|
| `Range: bytes=0-99`, `bytes=100-` or `bytes=-100` | `206` with `Content-Range`, `ETag` and the `X-Agent-FS-*` headers |
| A range outside the file | `416` with `Content-Range: bytes */<size>` |
| Several ranges, or a unit other than bytes | `200` with the whole file |
| A `Range` with `If-Range` | `200` with the whole file, because the server does not check `If-Range` |

With `If-Range`, a resumed download therefore never mixes two versions. `curl -C -` and `wget -c` do not send it. If someone replaced the file in between, they join the start of the old version and the end of the new one, without an error. So compare the SHA-256 of the finished file with `X-Agent-FS-Content-Hash`. If they differ, download the whole file again.

If someone replaces the file during one request, the server reads the range again. After 3 tries, it sends the whole file.

**Large files.** A body over 1 MiB arrives in chunks, without `Content-Length`. For the size, send a `HEAD` request. If the storage fails in the middle, the connection breaks, so a cut-off download never looks complete.

## Access control

The server checks your role on each request:

| What you do | What you need |
|---|---|
| Read operations, such as `ls`, `cat`, `search`, `signed-url` and `share-create` | `viewer` on the drive |
| Write operations, such as `write`, `edit`, `append`, `rm`, `mv`, `cp`, `revert` and `comment-add` | `editor` on the drive |
| `reindex` | `admin` on the drive |
| The `webhook-...` operations | A role on the drive, and `admin` on the drive or in the org. For a webhook of the whole org, `admin` in the org |
| Manage the members of a drive | `admin` on the drive or in the org |
| Manage members, invites and drives of an org | `admin` in the org |

- **Drives are visible only to their members.** Someone who makes a drive becomes its admin. Org admins are not on each drive, but they can add themselves.
- **No access looks like "does not exist".** Both answer `404`. The exception is the four routes for drive members, which answer `403` for a drive that exists.
- **A comment id works only in its own org and drive.** Elsewhere it gets `404`.

The server also writes audit events to its database: `api_key_created`, `api_key_reset`, `api_key_revoked`, `share_viewed` and `share_unlock_locked`. No route returns them.

### Signed URLs are bearer secrets

What `signed-url` returns depends on the storage of the server:

| Storage | `kind` in the answer | What the URL opens |
|---|---|---|
| S3 storage | `presigned` | The download itself. Anyone who has the URL can use it, without a key |
| Local disk, if the server has a [web app address](./web-app.md#connect-to-your-server) | `app` | The file in the web app. It needs a sign-in and does not expire |
| Local disk, without that address | none | You get `422 UNSUPPORTED_OPERATION` |

For a signed URL on S3 storage:

- The server checks your role only when it makes the URL. You cannot revoke the URL. It works until it expires, or until the file is moved or deleted.
- The default is 24 hours. `expiresIn` sets another time, from 60 seconds to 7 days. Use the shortest that works.
- Temporary storage credentials can end it sooner.
- Treat it like an API key: keep it out of logs, and out of places where you would not post a key.

To share a file from local disk with someone who has no account, use a share link.

### Share links are bearer secrets

`share-create` makes a public link with a token of 256 random bits. Without a password, the token is the only credential: anyone who has the link can open it. For the CLI and for examples, see [Share links and sites](./sharing.md).

A link ends when it expires, when someone revokes it with `share-revoke`, or when it reaches `maxViews`. It also ends when its creator is removed from the drive or the org.

| Parameter | Meaning |
|---|---|
| `path` | A file, or a folder for a site |
| `expiresIn` | Seconds, from 60 to 604800 (7 days). The default is 86400 (24 hours). `null` means no expiry |
| `maxViews` | How often the link opens. Only for files |
| `password` | 8 to 256 characters. Only for files |
| `generatePassword` | `true` lets the server choose the password. Only for files |

| Field of the answer | Meaning |
|---|---|
| `url`, `urlSource` | The link. With `"configured"`, it starts with the server's `AGENT_FS_PUBLIC_URL`: send it as it is. With `"request"`, it starts with the host of your request |
| `sharePath` | The link without the host. With `"request"`, add it to the address where you reached the API |
| `expiresIn`, `expiresAt` | Both are `null` for a link without expiry |
| `protected` | `true` if the link has a password |
| `password` | Only with `generatePassword`, and only this once |

The server stores only a SHA-256 hash of the token. So it shows the link once.

**The page of a file.** `GET /share/{token}` shows a preview and a **Download** button. `GET /share/{token}/download` sends the file.

- An expired, revoked, used-up or unknown link always shows the same page, "This link has expired". The status is `404` for an unknown token, else `410`.
- The page shows no API keys, org names or member details.
- A Markdown file can have callouts, footnotes, math and Mermaid diagrams. Its HTML shows as text, and an image as its alternative text.
- SVG files have no preview, only the download.
- The page runs only its own scripts. A strict `Content-Security-Policy` allows two inline scripts by hash. If a Markdown file needs them, it also allows fixed versions of Mermaid, KaTeX and highlight.js, with Subresource Integrity.
- Every answer has `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- With S3 storage, a download is a redirect to a signed URL that works for up to 5 minutes.
- A `HEAD` request and a link-preview bot count no view.
- With `maxViews`, `/download` works only after someone opened the page. The **Download** button of that page works for up to one hour, or for the whole [password session](#share-links-are-bearer-secrets). `/download` alone gets `403`.
- One IP address can send 120 requests a minute. `AGENT_FS_SHARE_RATE_LIMIT` on the server changes this.

**Password links.** A link with a password first shows a form, with status `401`. The form shows no file name, size or preview.

- The form posts to `POST /share/{token}/unlock`. A correct password counts as one view, and sets a session cookie (`HttpOnly`, `SameSite=Lax`) for this link only.
- The session lasts 12 hours, or until the link expires. In it, reloads and downloads need no password and count no views. The session that used the last view keeps working.
- `share-revoke` ends every session at its next request.
- After 5 wrong passwords in 15 minutes, an address gets `429` with `Retry-After` on that link, for up to 15 minutes.
- After 50 wrong passwords from all addresses in an hour, the link is locked for up to an hour. Only open sessions still work.
- A restart of the server resets both counters.
- The server stores only a bcrypt hash. You cannot read, change or remove a password: revoke the link and make a new one.
- A password in the address does not work.
- Send the password through another channel than the link.

**HTML files.** The page of a `.html` or `.htm` file shows it in a sandboxed `<iframe>`, with an **Open full page** link.

- Both load `GET /share/{token}/raw`. The server always sends this page itself, up to 25 MiB, else `413`. A download has the type `application/octet-stream`.
- The sandbox gives the page an opaque origin, so it cannot read the storage or cookies of the server's address.
- The link shares only this one file. Images and styles next to it answer `404`. If the page needs them, share the folder.

**Site shares.** For a folder, `share-create` returns `kind: "site"` and a link to `/site/{token}/`. The files keep their relative paths, so styles, scripts, images and `fetch` calls work.

> [!WARNING]
> Anyone with the link, and every script on the pages, can read all files in the folder and its subfolders. Do not share a folder that also holds secrets.

| Request below `/site/{token}/` | Answer |
|---|---|
| A file | The file as it is |
| The folder, or a path that ends in `/` | Its `index.html` |
| A folder without `index.html` | `302` to its only HTML page, or else a list of its HTML pages. The list never names other files or subfolders |
| A folder without an HTML page | `404` |
| A subfolder without the last `/` | `301` to the path with `/`, if that opens a page |
| A path with `.` or `..` | The server resolves it first, as a browser does. If the result is in the folder, you get that file. The link never opens a file outside the folder |
| A `.` or `..` next to an encoded slash (`%2F`), or a NUL character | `400` |
| A `Range` | `206`, or `416` for a range outside the file, as for [raw file bytes](#raw-file-bytes). So video and audio can seek |
| A file over 25 MiB | `413`. With a `Range`, one answer has at most 25 MiB, and players ask for the rest |
| Any request after the link ended | `410` |

- Name your pages `.html`. The server sends a `.htm` page as `application/octet-stream`, which browsers download.
- Folders take no `maxViews` and no password, and the server does not count their views.
- To revoke a site, pass its folder as `path`, or its `id`.
- `GET /share/{token}` with the token of a site redirects to the site.
- One IP address can send 600 requests a minute, because one page loads many files. `AGENT_FS_SITE_RATE_LIMIT` on the server changes this.

The server sends every file itself, without a redirect to the storage. Each answer has these headers:

| Header | Value |
|---|---|
| `Content-Security-Policy` | `sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; frame-ancestors *` |
| `Access-Control-Allow-Origin` | `*`. `OPTIONS` answers CORS preflights |
| `Access-Control-Expose-Headers` | `Accept-Ranges, Content-Length, Content-Range` |
| `Cache-Control` | `no-store` |
| `Referrer-Policy` | `no-referrer` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Robots-Tag` | `noindex` |

In this sandbox a page has no `localStorage`, `sessionStorage` or cookies. Fonts and scripts from other addresses still load.

**Listing links.** `share-list` returns links without their tokens or URLs, newest first. These parameters change the list:

| Parameter | Meaning |
|---|---|
| `scope` | `"drive"` (default) is the links of one drive that you are on. An admin of the drive or the org sees all of them (`visibility: "all"`), others only their own (`"own"`). `"mine"` is your own links on every drive of this org where you are still a member |
| `path` | The links to this file or folder, and the sites that contain it. `relation` is `"exact"` or `"covering"`. Not with `"mine"` |
| `includeInactive` | `true` adds links that ended. The default is active links only |
| `limit`, `offset` | Pages of 100 links, or up to 500. `total` is the full number |

| Field of a link | Meaning |
|---|---|
| `id`, `drive`, `path`, `kind` | To revoke a link, pass its `id` to `share-revoke`, with `drive.id` as the `driveId` |
| `status` | `active`, `expired`, `exhausted` (no views left) or `revoked` |
| `createdAt`, `createdBy` | When, and who |
| `expiresAt` | `null` for a link without expiry |
| `views`, `maxViews`, `lastViewedAt` | How often it was opened. `maxViews` is `null` without a limit |
| `protected` | `true` if it has a password. The password is never in the list |
| `revokedAt`, `revokedBy` | When, and who. `revokedBy` is also `null` if the link ended with the removal of its creator, or if an old server revoked it |
| `canRevoke` | If you can revoke it |

**Comments on HTML pages.** The web app opens a page of a site with `?__afs_comments=1`, and the server adds a small script to it. The script tells the web app the page text and what the reader selects, and marks the commented text. It holds no key and gets no comment text. Without the web app around it, it does nothing. The sandbox and the headers stay the same.

**Links on framed HTML pages.** In a frame, the sandbox keeps links to other sites inside the frame. So if a request has `Sec-Fetch-Dest: iframe` or `frame`, the server adds a script that opens such links in a new tab. It leaves these links as they are:

- links to files of the site
- links that have a `target`, and downloads
- clicks that the page handles itself

Browsers send `Sec-Fetch-Dest` only to `https` addresses and `localhost`. A page with one of these two scripts is always sent whole, without ranges. All other answers are the stored bytes.

## Operations

Send each operation to [`POST /orgs/{orgId}/ops`](#post-orgsorgidops) as `{"op": "<name>", ...}` with its parameters. An error is `{"error": "<CODE>", "message": "..."}`, and some errors add a `suggestion`. See [Errors and limits](./errors-and-limits.md).

| Category | Operations |
|---|---|
| **Content** | `write`, `cat`, `edit`, `append`, `tail` |
| **Large uploads** (S3 storage only) | `upload-start`, `upload-part-url`, `upload-finish`, `upload-abort` |
| **Navigation** | `ls`, `stat`, `reveal`, `tree`, `glob`, `find` |
| **File management** | `rm`, `mv`, `cp` |
| **Versions** | `log`, `diff`, `revert` |
| **Search** | `grep`, `fts`, `search`, `vec-search` |
| **SQL** | `sql` (see [SQL queries](./sql.md)) |
| **Maintenance** | `recent`, `reindex` |
| **Comments** | `comment-add`, `comment-list`, `comment-get`, `comment-update`, `comment-delete`, `comment-resolve` (`resolved: false` reopens) |
| **Comment notifications** | `comment-notification-list`, `comment-notification-read` |
| **Drive members** | `drive-members` |
| **Favorites** | `favorite-add`, `favorite-remove`, `favorite-list` |
| **Sharing** | `signed-url`, `share-create`, `share-revoke`, `share-list` |
| **Webhooks** | `webhook-create`, `webhook-list`, `webhook-update`, `webhook-delete`, `webhook-test`, `webhook-deliveries`, `webhook-redeliver` |

[Operations](https://agent-fs.dev/docs/operations) has the parameters of each one.

**Favorites.** Stars on files and folders, for yourself:

- They belong to the account of the API key. Nobody else sees them, and no parameter names another user.
- Each drive has its own stars. You need the `viewer` role.
- `favorite-add` gets `404` for a path that does not exist.
- If a file moves, the stars of all users move with it. If it is deleted, they are gone. The star of a folder goes when the folder is empty.

**Webhooks.** Signed HTTP calls to your URL when a comment or a file changes:

- `webhook-create` takes `url` and `eventTypes`. You can add `scope`, `description` and `pathPrefix`.
- Its answer has the signing secret (`whsec_...`) once. No other operation shows this secret again.
- `file.changed` must be in `eventTypes` by name. `pathPrefix` limits it to one folder.
- `webhook-test` sends a signed test now. `webhook-deliveries` lists what was sent, and `webhook-redeliver` sends one delivery again.
- The server delivers events only with `AGENT_FS_WEBHOOK_WORKER=true`.

[Webhooks](./webhooks.md) has the events, the payloads and how to check a signature.

## Extra API request headers in the CLI

If a gateway in front of the server needs its own headers, the CLI can send them with each request. Set `AGENT_FS_API_HEADERS` to a JSON object of names and text values:

```bash
AGENT_FS_API_HEADERS='{"X-Example-Header":"example-value"}' agent-fs auth whoami
```

To keep the values out of your shell history, save them in the `apiHeaders` object of `~/.agent-fs/config.json`. `AGENT_FS_API_HEADERS` replaces the whole saved object, unless it is empty. Set it to `{}` to turn the saved headers off for one command.

- The CLI sends the headers with API calls, event streams, and uploads and downloads. Parts of a large upload go straight to the storage, without them.
- It refuses `Authorization`, `Content-Type`, `Accept`, `Range`, the `If-...` headers, `X-Agent-FS-...`, and transport headers such as `Host`. For your key, use `AGENT_FS_API_KEY`.
- With extra headers, the CLI stops at a redirect. For most errors it shows only the status and the [code](./errors-and-limits.md#error-codes), because a gateway can repeat your headers in its text.
- `agent-fs mcp` sends the headers too: see [MCP setup](./mcp-setup.md#environment-variables).
- A [mount](./mounting/README.md) on macOS sends them. On Linux, `mount --remote` refuses them.
