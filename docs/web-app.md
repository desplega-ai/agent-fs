# The web app

Browse, search, edit and comment on your files at [live.agent-fs.dev](https://live.agent-fs.dev). The web app stores no files: your browser talks to your agent-fs server.

## Connect to your server

You need the server's address and your API key. If you run the server, set `appUrl`, or most files on local disk do not open. Otherwise, run only the last command:

```bash
# In a container, set AGENT_FS_APP_URL instead
agent-fs config set appUrl https://live.agent-fs.dev
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local agent-fs daemon start

# Print the key that onboard or auth register saved
# If you saved your key with config set apiKey, run agent-fs config get apiKey instead
agent-fs config get auth.apiKey
# af_3dd8...
```

1. Open [live.agent-fs.dev](https://live.agent-fs.dev).
2. In **Endpoint URL**, enter the address of the server. On your own machine it is `http://127.0.0.1:7433`.
3. In **API key**, paste the key. Click **Connect**.

The top bar then says **Connected**.

**Register new account** gives you an empty drive, if the server accepts your email domain. Other people's files need an [invite](#accept-an-invite). The key of a new account is only in this browser. Open **Details**, as below, and copy it to a safe place.

The web app keeps the key in this browser and sends it only to your server. To see or remove it, open the account menu, click **Add account**, and use **Details** or the trash icon. The trash icon deletes the key from this browser at once. If you have no copy, you lose the account.

## The web app cannot connect

`Invalid API key` means that the server answered: check the key. `Failed to fetch` comes from the browser and gives no reason.

| Your server | What to do |
|---|---|
| Is on your machine, at `127.0.0.1` | Use Chrome, Edge or Firefox there, and allow local network access if asked. Safari blocks the call: [host the web app yourself](#host-the-web-app-yourself) |
| Is on another machine, at an `http://` address | Give it an https address. Browsers [block calls](https://developer.mozilla.org/en-US/docs/Web/Security/Mixed_content) from an https page to most `http://` addresses |
| Allows only some web addresses (CORS) | Add `https://live.agent-fs.dev` to `server.cors.origins`, and restart the server. The default allows all |
| Is behind a proxy with its own sign-in | First [limit who can register](./deployment.md#https-and-open-registration): without that sign-in, everyone who reaches the server can make an account. Then turn the sign-in off for agent-fs. The web app cannot pass it, and some of its calls carry no key |

Test the address and CORS:

```bash
curl -si https://agent-fs.example.com/health \
  -H "Origin: https://live.agent-fs.dev"
```

```text
HTTP/1.1 200 OK
Access-Control-Allow-Origin: *
...

{"ok":true,"version":"0.18.61", ...}
```

If `Access-Control-Allow-Origin` is missing, set the list again, with every web address that you use:

```bash
agent-fs config set server.cors.origins '["https://live.agent-fs.dev"]'
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local agent-fs daemon start
```

## Files are listed but do not open

A text file shows `Content preview not available`, or an image shows `Failed to load image`.

- **Local disk:** set `appUrl` as [above](#connect-to-your-server), and restart the server.
- **S3 storage:** the browser loads the file straight from the storage. If it cannot reach the server's `S3_ENDPOINT`, set `S3_PUBLIC_ENDPOINT` to an address that it can. The bucket needs a CORS rule that allows `GET` from the web app. Without it, images open but text does not.

## What you can do

- **Files:** browse the tree, create or upload with the **New** and **Upload** buttons, or drop files on a folder view. The default upload limit is 100 MB per file.
- **Search:** Cmd+K or Ctrl+K [finds names](./search.md). Click **Search** below the field to look inside files.
- **Open a file** to read Markdown, code, images, PDF, audio, video, HTML pages or tables (CSV, `.xlsx`, Parquet, SQLite). You can edit text, see the [version history](./versions.md), [comment](./comments.md) on text that you select, [query data files](./sql.md) and [share](./sharing.md).
- **Drive menu:** manage [members](./members.md) and [webhooks](./webhooks.md), as an admin.
- **Account menu:** manage your API keys and share links.

Press `?` for the keyboard shortcuts.

Saving, uploading and commenting need the [editor role](./concepts.md#roles-viewer-editor-and-admin). If someone saves the file while you edit it, your save fails with a [conflict](./versions.md#after-a-conflict). Copy your text, click **Cancel**, reload the page, and add your text again.

The web app cannot go back to an earlier version: use `revert`. It also cannot rename or delete a folder.

> [!WARNING]
> An HTML file runs its scripts when you open it. They can read every file in its folder and the folders below, and send the content to another site. At the drive root that is the whole drive, so the web app asks first. Open only pages that you trust.

## Link to a file

**Copy link** gives the address of the open file to people with access to the drive. For anyone else, make a [share link](./sharing.md).

When `appUrl` is set, your agents get the link too:

```bash
agent-fs stat /launch/announcement.md
```

```text
Path:          /launch/announcement.md
...
App URL:       https://live.agent-fs.dev/file/~/8f30aa54/077e0db8/launch/announcement.md
```

Over MCP and HTTP, the results of `stat`, `write` and `edit` have it as `appUrl`.

The link does not name the server: it opens with the active account. To fill in the server address for someone who is not connected, add `?apiUrl=https://agent-fs.example.com`.

## Accept an invite

An org admin [invites you](./members.md) and sends you a link. Open it, check the inviter and the server, and click **Create account and accept**. With an existing account, click **I already have an account**, connect, and click **Accept**.

- The link works once, for 7 days, and only for the invited email address.
- If the server limits email domains, it refuses new accounts from other domains.
- If the page asks for the server address, ask the inviter.
- The key of a new account is only in this browser. [Copy it](#connect-to-your-server) to a safe place.

## Sign in with Agent Swarm

With a swarm, you need no key. In a browser without an account, open a file link that the swarm's agents post: `https://live.agent-fs.dev/file/~/<org id>/<drive id>/<path>?apiUrl=<server>`. Click **Continue with** your swarm's host, and confirm. A link with names, from **Copy link** or the address bar, asks for a key instead. The new key works only in the swarm's org. See [the setup](./agent-swarm.md#sign-in-to-the-web-app-with-your-swarm).

Without a swarm, you can still see **Continue with app.agent-swarm.dev**. Click **Use an API key instead**.

## Host the web app yourself

Do this for Safari with a local server, or for privacy: live.agent-fs.dev receives the path of each file link that you open, and uses Plausible analytics.

```bash
docker run --rm -p 8080:8080 ghcr.io/desplega-ai/agent-fs-live:latest
```

Open `http://localhost:8080` and [connect](#connect-to-your-server). The image sends no [telemetry](./telemetry.md) and has no analytics. Point the server's `appUrl` at it, so that local disk files open.

For a team:

- Serve it over https. Without https, **Connect** works only on `localhost` and `127.0.0.1`.
- If you limit CORS, add the new address to `server.cors.origins`.
- The code editor loads from `cdn.jsdelivr.net`. Without internet, Markdown opens but code does not.
