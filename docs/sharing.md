# Share links and sites

Make a link that anyone can open in a browser, without an account. You choose when it expires, and you can revoke it at any time.

```bash
agent-fs share-create /launch/announcement.md
```

```text
https://agent-fs.example.com/share/by9WJ74C...

Expires: 2026-12-26 23:24:45Z (86400s)
Views:   unlimited
ID:      43ecc77f  (revoke: agent-fs share-revoke 43ecc77f)
```

Send the first line of the output. This page shortens links and ids.

- agent-fs shows a link and its password only once. If you lose one, make a new link.
- A link that starts with `http://127.0.0.1` opens only on your own machine. First [set the public address](#why-a-link-starts-with-127001).
- Do not send an `App:` line, if there is one. It is for members of the drive.
- In the web app, click **Share** on an open file, or right-click a folder and choose **Share as site**.

## Invite, share link, site or signed URL?

| | Who can open it | For how long | What they see |
|---|---|---|---|
| **[Invite](./members.md)** to the drive | The person or agent you invite | Until you remove them | The whole drive, with history and comments |
| **Share link** to a file | Anyone with the link, and the password if you set one | 24 hours by default, 7 days at most, or no expiry | The current version of one file |
| **[Site](#publish-a-folder-as-a-website)**, a link to a folder | Anyone with the link | The same | Your web pages, and all other files in the folder |
| **[Signed URL](#direct-downloads-and-signed-urls)** of a file, S3 storage only | Anyone with the URL | 24 hours by default, 7 days at most. You cannot revoke it | One file, as a download |

## Share one file

Visitors see the file and a **Download** button, but not its folder, history, comments or your name.

- The page shows Markdown, text, code, images, PDF, audio, video and HTML. Office files, archives, SVG and text over 1 MB have only the button.
- Images and relative links inside a Markdown file do not work.
- An HTML file loads without the styles and images next to it. Share its folder instead.
- With S3 storage, the download address shows the file's full path, with its folder names.
- One address can make 120 requests a minute to file links. `AGENT_FS_SHARE_RATE_LIMIT` changes this.

## Set an expiry, a view limit or a password

This link works for one hour, opens once and asks for a password:

```bash tab="CLI"
agent-fs share-create /sales/offer.pdf \
  --expires-in 3600 --one-off --generate-password
# https://agent-fs.example.com/share/WmrVheP7...
#
# Expires: 2026-12-26 00:24:45Z (3600s)
# Views:   one-off (1 view)
# Password: RB7N-T6WZ-KT79-JBDG  (shown once)
# ...
# ID:      71849c93  (revoke: agent-fs share-revoke 71849c93)
```

```json tab="MCP"
{
  "name": "share-create",
  "arguments": {
    "path": "/sales/offer.pdf",
    "expiresIn": 3600,
    "maxViews": 1,
    "generatePassword": true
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
    "op": "share-create",
    "path": "/sales/offer.pdf",
    "expiresIn": 3600,
    "maxViews": 1,
    "generatePassword": true
  }'
```

The answer over MCP and HTTP has the link in `url` and the password in `password`.

| Limit | CLI | MCP and HTTP |
|---|---|---|
| Expiry in seconds, 60 to 604800 (7 days) | `--expires-in 3600` | `"expiresIn": 3600` |
| No expiry | `--expires-in never` | `"expiresIn": null` |
| One view | `--one-off` | `"maxViews": 1` |
| Several views | `--max-views 5` | `"maxViews": 5` |
| A password that agent-fs makes | `--generate-password` | `"generatePassword": true` |
| Your own password, 8 to 256 characters | `--password-stdin`, from a pipe | `"password": "..."` |

- Each time the page opens, it uses one view. Reloads and mail scanners can count too. Previews in Slack and WhatsApp do not.
- After a view, the **Download** button of a view-limited link works for up to one hour.
- With a password, only a correct password uses a view. The file then opens in that browser for up to 12 hours.
- After 5 wrong passwords, an address must wait up to 15 minutes. After 50 from all addresses, new visitors wait up to an hour.
- MCP has the tools `share-create`, `share-list`, `share-revoke` and `signed-url`. They reach only [the agent's own drive](./concepts.md#which-drive-an-mcp-tool-uses).

> [!WARNING]
> MCP and HTTP ignore an unknown name without an error. With `oneOff`, you get unlimited views. Check `maxViews` and `expiresAt` in the answer.

## Publish a folder as a website

Save a static HTML site in a folder, then share the folder:

```bash
agent-fs write /reports/signups/index.html --file index.html
agent-fs write /reports/signups/style.css --file style.css
agent-fs write /reports/signups/data.json --file data.json

agent-fs share-create /reports/signups --expires-in 604800
```

```text
Site: https://agent-fs.example.com/site/1FDoVT_y.../

Expires: 2027-01-01 23:24:45Z (604800s)
ID:      046a5b0f  (revoke: agent-fs share-revoke 046a5b0f)
```

- The link opens `index.html`, or else the only HTML page, or a list of the HTML pages. Without an HTML page, visitors get `Not found`. Name the pages `.html`: browsers download a `.htm` page.
- Relative links work. Scripts and fonts from a CDN load too.
- The pages run in a sandbox, without cookies or `localStorage`.
- A site cannot have a password, a view limit or a view count.
- A file over 25 MB does not load, except audio and video in a player.
- One address can make 600 requests a minute. Behind a proxy, that can mean all visitors: raise `AGENT_FS_SITE_RATE_LIMIT`.

> [!WARNING]
> Every file in the folder and its subfolders is public, also files that you add later or that no page links to. `share-create /` publishes the whole drive.

## List and revoke links

```bash
agent-fs share-list
```

```text
ID        PATH                     KIND  STATUS  PW   EXPIRES               VIEWS  ...
71849c93  /sales/offer.pdf         file  active  yes  2026-12-26 00:24:45Z  0/1
43ecc77f  /launch/announcement.md  file  active  -    2026-12-26 23:24:45Z  3
046a5b0f  /reports/signups/        site  active  -    2027-01-01 23:24:45Z  0
Revoke one: agent-fs share-revoke <id>
```

`share-list` and `share-revoke` work on the current drive. For another drive, add `--drive <id>`.
An admin of the drive sees and revokes everyone's links. Others see and revoke only their own.

```bash
# Links that show this file. A site has the mark (covers)
agent-fs share-list /reports/signups/data.json

# Your links in all drives of the org, also those that ended
agent-fs share-list --mine --include-inactive
```

To revoke a link, use its id. Visitors then see `This link has expired`.

```bash
agent-fs share-revoke 43ecc77f
# Revoked 1 share link.

# Every link to one file or folder
agent-fs share-revoke --path /reports/signups
# Revoked 1 share link.
```

In the web app, open **Shared links** in the account menu. When someone is removed from the drive, their links end for good.

## When the file changes, moves or is deleted

A link belongs to a path. After an edit, it shows the new version. After a move or a delete, a file link shows `This file is no longer available`, and a site shows `Not found`. The link does not end.

> [!WARNING]
> If someone saves a new file at the old path, the old link shows it. Revoke the links before you move or delete a file.

## Why a link starts with 127.0.0.1

The server builds a link from the address that your CLI or agent uses. Nobody else can open a `127.0.0.1` link. On the server, set the address that others use:

```bash
# In a container, set AGENT_FS_PUBLIC_URL instead
agent-fs config set server.publicUrl https://agent-fs.example.com
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local agent-fs daemon start
```

- The address must start with `https://` or `http://`, or the server does not start.
- Others must be able to [reach the server](./deployment.md#3-team-shared-server) at this address.
- With S3 storage, a share link takes images, PDF, audio, video and downloads from the storage. If visitors cannot reach it, set `S3_PUBLIC_ENDPOINT`.

## Treat a link as a secret

- Use the shortest expiry that works, and a password for anything private. Send the password through another channel.
- Keep links out of logs, commits and public tickets.
- Every member of a drive, viewers included, can publish all its files. An admin can check `share-list`.

## Direct downloads and signed URLs

A share link opens a web page. In a script, add `/download` to get the file itself. The link must have no view limit and no password.

```bash
curl -fL -o announcement.md \
  "https://agent-fs.example.com/share/by9WJ74C.../download"
```

With S3 storage, a signed URL (presigned URL) downloads straight from the storage:

```bash
agent-fs signed-url /sales/offer.pdf --expires-in 3600
```

It works until it expires, or until you move or delete the file. Temporary storage credentials can end it sooner.

On local disk, the command fails, or prints a web app link. That link needs a sign-in and does not expire.
