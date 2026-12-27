# Deployment Guide

Run an agent-fs server for yourself, for a team or for many agents. This page has the steps, and the settings for storage, embedding models and `config.json`.

New to agent-fs? Start with [Getting started](./getting-started.md). Then choose a setup:

| Your case | Where your files are |
|---|---|
| [You work alone](#1-single-developer-local) | Local disk |
| [You work alone, with your own bucket](#2-single-developer-remote-s3) | S3 storage |
| [People and agents share one server](#3-team-shared-server) | Local disk or S3 storage |
| [Many agents in different places share one server](#4-multi-agent-hosted) | Local disk or S3 storage |

To run the server in a container, see [Docker](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#docker--ghcr) or [Fly.io](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#flyio-deployment).

Local disk needs nothing else, and always keeps old versions. Choose S3 storage for [signed URLs](./sharing.md#direct-downloads-and-signed-urls), for [files over 100 MiB](./errors-and-limits.md#file-size-limits), or for a server with a small disk.

## 1. Single Developer, Local

Everything runs on your machine: the server, a SQLite database and your files.

### Prerequisites

- [Bun](https://bun.sh) 1.4.0 or newer
- On a Mac, SQLite from [Homebrew](https://brew.sh): `brew install sqlite`
- [Docker](https://docker.com), only for MinIO, which is S3 storage on your machine

### Setup

> [!WARNING]
> Do this only on a machine that does not use agent-fs yet: `onboard` replaces the storage settings of an existing install, and can delete saved keys.

```bash
bun add -g @desplega.ai/agent-fs

# Make the storage folder, the database and your account
agent-fs onboard --filesystem -y

# onboard does not start the server
EMBEDDING_PROVIDER=local agent-fs daemon start
```

`EMBEDDING_PROVIDER=local` keeps the text of your files on this machine, [also when a key for OpenAI or Google is set](#embedding-providers). Use it each time you start the server.

Check that it works:

```bash
agent-fs write /hello.md --content "Hello from agent-fs"
agent-fs cat /hello.md
```

```text
✓ wrote /hello.md (v1, 19 B)
Hello from agent-fs
```

Your data is in the folder `~/.agent-fs`:

| File or folder | What it holds |
|---|---|
| `storage/` | Your files, with their old versions |
| `agent-fs.db` | Accounts, history, comments, and the search index with the text of your files |
| `config.json` | Your keys and the [settings](#configuration-reference) |
| `agent-fs.log` | The log of the server |
| `models/` | The local [embedding model](#embedding-providers), which the server downloads |

**MinIO.** For S3 storage on your machine, start a new install with these two commands instead:

```bash
# Starts the Docker container agent-fs-minio, with the bucket agentfs
agent-fs onboard -y

# Keeps old versions in the bucket, so that you can go back to them
EMBEDDING_PROVIDER=local S3_ENABLE_VERSIONING=true agent-fs daemon start
```

- After a reboot, run `docker start agent-fs-minio` before you start the server.
- On an existing install, `onboard -y` changes the storage [without your files](#2-single-developer-remote-s3), and resets the embedding settings.

### Running as a daemon

```bash
# Start the server in the background
EMBEDDING_PROVIDER=local agent-fs daemon start

# See if it runs
agent-fs daemon status

# Stop it
agent-fs daemon stop
```

The server listens on `127.0.0.1:7433`, so only programs on your machine can reach it. The CLI and `agent-fs mcp` need it. It also answers [HTTP requests](./api-reference.md), and MCP clients at `/mcp`. After a reboot, start it again.

## 2. Single Developer, Remote S3

The server runs on your machine and keeps your files in your own bucket. This works with AWS S3, Cloudflare R2 and other storage with an S3-compatible API. Storage without one, such as Convex File Storage, does not work.

### Setup

agent-fs does not create the bucket, so create it first. Then set up a new install:

> [!WARNING]
> Do this only on a machine that does not use agent-fs yet: `onboard` replaces the storage settings of an existing install, and can delete saved keys.

```bash
agent-fs onboard \
  --s3-endpoint "https://ACCOUNT_ID.r2.cloudflarestorage.com" \
  --s3-bucket "agentfs" --s3-region "auto" \
  --s3-access-key "YOUR_ACCESS_KEY" --s3-secret-key "YOUR_SECRET_KEY"
```

`onboard` asks for the email address of your account. [S3 Provider Notes](#s3-provider-notes) has the endpoint and the region of each provider. Then start the server:

```bash
# To use OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local agent-fs daemon start
```

To change an existing install instead:

```bash
agent-fs config set s3.provider s3
agent-fs config set s3.endpoint "https://ACCOUNT_ID.r2.cloudflarestorage.com"
agent-fs config set s3.bucket "agentfs"
agent-fs config set s3.region "auto"
agent-fs config set s3.accessKeyId "YOUR_ACCESS_KEY"
agent-fs config set s3.secretAccessKey "YOUR_SECRET_KEY"
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local agent-fs daemon start
```

> [!WARNING]
> agent-fs does not copy your files to the new storage. `log` and `find` still show them, but `cat` cannot open them. To go back to local disk, set `s3.provider` to `local` and restart the server.

Check the settings and the connection:

```bash
agent-fs config validate
```

```text
...
  ✓ S3 config: s3 → https://ACCOUNT_ID.r2.cloudflarestorage.com/agentfs
  ✓ S3 connectivity: Connected
...
```

### AWS without a key pair

On AWS, you can leave out the two key flags:

```bash
agent-fs onboard --s3-endpoint "https://s3.eu-west-1.amazonaws.com" \
  --s3-bucket "agentfs" --s3-region "eu-west-1"
```

The AWS SDK then uses an IAM role (EKS Pod Identity, IRSA, ECS or EC2), an SSO profile, or temporary credentials from the environment. It renews role and SSO credentials before they expire.

**A key pair wins over the SDK.** The server uses the first pair that is set:

1. `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, if `AWS_SESSION_TOKEN` is not set
2. `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`
3. `s3.accessKeyId` and `s3.secretAccessKey` in `config.json`

With `AWS_ACCESS_KEY_ID` and `AWS_SESSION_TOKEN` set, the server ignores all three. The SDK then reads the `AWS_` variables, or the profile in `AWS_PROFILE` if that is set.

To change from a key pair to a role, unset the variables, clear the saved keys and restart the server:

```bash
agent-fs config set s3.accessKeyId ""
agent-fs config set s3.secretAccessKey ""
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local agent-fs daemon start
agent-fs config validate
```

```text
...
  ✓ S3 config: s3 → https://s3.eu-west-1.amazonaws.com/agentfs (AWS default credentials)
...
```

If the SDK finds no valid credentials, `config validate` shows the reason. File operations fail with `STORAGE_UNAVAILABLE`, and `/ready` answers with status 503.

**Signed URLs can end early.** A signed URL stops working when the credentials that signed it expire. `expiresAt` in the answer shows the real end, if the server knows it. It does not know it for:

- session keys in a profile
- `AWS_` variables without `AWS_CREDENTIAL_EXPIRATION`
- the output of a `credential_process` without `Expiration`

### S3 Provider Notes

| Provider | `endpoint` | `region` | Can keep [old versions](#s3-versioning) |
|---|---|---|---|
| **MinIO** | `http://localhost:9000` | `us-east-1` | Yes |
| **AWS S3** | `https://s3.<region>.amazonaws.com` | Your region | Yes |
| **[DigitalOcean Spaces](https://docs.digitalocean.com/reference/api/spaces/)** | `https://<region>.digitaloceanspaces.com` | Your region | Yes |
| **[Tigris](https://www.tigrisdata.com/docs/api/s3/)** | `https://t3.storage.dev` | `auto` | Only with [snapshots](https://www.tigrisdata.com/docs/buckets/snapshots-and-forks/) |
| **[Cloudflare R2](https://developers.cloudflare.com/r2/api/s3/api/)** | `https://<account>.r2.cloudflarestorage.com` | `auto` | No |
| **[Bunny Storage](https://bunny.net/docs/storage/s3)** | `https://<region>-s3.storage.bunnycdn.com` | Your region, such as `de` | No |

- agent-fs always uses path-style addresses (`<endpoint>/<bucket>/<key>`). No setting changes this.
- According to [its docs](https://www.tigrisdata.com/docs/buckets/public-bucket/), Tigris does not support these addresses for buckets made since 19 February 2025. Test your bucket with `agent-fs config validate`.
- The S3 API of Bunny Storage is a preview. You can turn it on only when you create the storage zone.

### S3 Versioning

`revert` and `diff` need a bucket that keeps old versions. The server can turn this on when it starts:

```bash
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local S3_ENABLE_VERSIONING=true agent-fs daemon start
```

The server log then says `storage bucket versioning enabled`. You need the variable only once, because the bucket keeps the setting. Your access key must have the right to change it.

Or turn it on in the storage, then restart the server:

```bash
# AWS
aws s3api put-bucket-versioning --bucket agentfs \
  --versioning-configuration Status=Enabled

# MinIO, with your own alias for the server
mc version enable myminio/agentfs
```

- On Tigris, turn on snapshots for the bucket in its dashboard instead.
- The bucket grows, because it keeps every old version. Versions from before the change cannot come back.
- The server checks the setting only when it starts. If the storage was down then, `revert` fails until you restart the server.
- Without versioning, `revert` fails with `UNSUPPORTED_OPERATION`, and `diff` [cannot compare](./versions.md#which-storage-keeps-old-content) the content.

## 3. Team, Shared Server

One server for several people and agents. Each of them has an account, and you invite them to the drives that they share.

### Setup

Install [Bun](#prerequisites) and agent-fs on a machine that everyone can reach:

> [!WARNING]
> Do this only on a machine that does not use agent-fs yet: `onboard` replaces the storage settings of an existing install, and can delete saved keys.

```bash title="On the server"
bun add -g @desplega.ai/agent-fs
agent-fs onboard --filesystem -y
```

For files in a bucket, use the `onboard` command from [setup 2](#2-single-developer-remote-s3) instead.

By default, the server listens on `127.0.0.1`, which only the same machine can reach. Open it in one of two ways:

- For the internet, put a [proxy with HTTPS](#https-and-open-registration) in front of it.
- In a private network that you trust, such as a VPN, let other machines connect directly:

  ```bash title="On the server, in a private network"
  SERVER_HOST=0.0.0.0 SERVER_PORT=7433 agent-fs server
  ```

If `OPENAI_API_KEY` or `GEMINI_API_KEY` is set on that machine, the server sends the text of all files to OpenAI or Google. [Choose the provider yourself](#embedding-providers).

`agent-fs server` takes no flags and stays in the foreground, so a service manager such as systemd can run it. GitHub has the list of [all variables of the server](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#environment-variables-reference).

The server sends [anonymous usage data](./telemetry.md), unless you turn that off.

### HTTPS and open registration

> [!WARNING]
> Anyone who can reach this server can make an account, and over `http://`, API keys travel without encryption. On the internet, add HTTPS and limit who can register.

agent-fs has no TLS of its own. Run a reverse proxy such as Caddy or nginx on the same machine, and start the server like this:

```bash title="On the server, behind the proxy"
AGENT_FS_PUBLIC_URL=https://agent-fs.example.com \
AGENT_FS_REGISTER_ALLOWED_DOMAINS=example.com,agents.example \
  agent-fs server
```

- Without `SERVER_HOST`, only programs on this machine can reach the server. So nobody can go around the proxy.
- `AGENT_FS_PUBLIC_URL` is the start of each [share link](./sharing.md).
- `AGENT_FS_REGISTER_ALLOWED_DOMAINS` refuses all other email domains. It does not check who owns an address.
- By default, agent-fs takes uploads of up to 100 MiB, but nginx stops at 1 MB. Raise `client_max_body_size` there.
- Behind a proxy, all visitors without a key count as one IP address. Check the [rate limits](./errors-and-limits.md#rate-limits).
- Make [backups](#database).

### Register users

> [!WARNING]
> `auth register` replaces the key that `onboard` or an earlier `auth register` saved on this machine, without a question. If you still need that key, first copy it with `agent-fs config get auth.apiKey`. Nobody can show it to you again.

Each person and each agent makes an account:

```bash tab="CLI"
agent-fs config set apiUrl https://agent-fs.example.com
agent-fs auth register alice@example.com
```

```bash tab="HTTP"
curl -X POST https://agent-fs.example.com/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email": "alice@example.com"}'
```

- The answer over HTTP has `apiKey`, `userId` and `orgId`.
- The server shows the key only once. The CLI also saves it.
- A new account has one empty drive of its own, and sees no other files. For shared files, make a [team org](./concepts.md#personal-orgs-and-team-orgs), and [invite](./members.md) the others.

### Client configuration

If you already have a key, save it with the address of the server:

```bash
agent-fs config set apiUrl "https://agent-fs.example.com"
agent-fs config set apiKey "YOUR_API_KEY"
agent-fs ls /
```

Or set two environment variables, which win over the saved settings:

```bash
export AGENT_FS_API_URL="https://agent-fs.example.com"
export AGENT_FS_API_KEY="YOUR_API_KEY"
```

`agent-fs mcp` uses the same settings. See [MCP setup](./mcp-setup.md).

### RBAC

An account has one role in the org, and another on each drive that it can open. For files, only the role on the drive counts:

| Role on a drive | What it allows |
|---|---|
| `viewer` | Read and search files, run SQL, see history and comments, make share links |
| `editor` | Also write, move, delete and restore files, and comment |
| `admin` | Also manage the drive's members, webhooks and all its share links, and run `reindex` |

- Only an org admin can make drives, invite people to the org, change their role in it and remove them.
- An org admin can also manage the members of every drive in the org, but needs a role on a drive to open its files.
- Everyone on a drive can see its members with `agent-fs members`. Only admins see the roles.
- Without a role on a drive, file operations answer `404`, as if the drive did not exist.
- No account is an admin of the whole server.

[Orgs, drives and roles](./concepts.md) has all the rules.

## 4. Multi-Agent, Hosted

One server for agents that run in different places, for example on laptops, in CI jobs and in sandboxes.

### Architecture

```mermaid
flowchart LR
  agents[Your agents<br/>CLI, HTTP API or<br/>mounted folder] --> server[agent-fs server]
  server --> db[(database<br/>SQLite or Postgres)]
  server --> files[(file storage<br/>local disk or S3)]
```

### Setup

1. Run a [shared server](#3-team-shared-server) with HTTPS.
2. Make an account for each agent. The history then shows which agent saved each version. The email address needs no mailbox:

   ```bash
   # AGENT_FS_API_URL is the address of the server
   for name in researcher writer; do
     curl -sX POST "$AGENT_FS_API_URL/auth/register" \
       -H "Content-Type: application/json" \
       -d "{\"email\": \"$name@agents.example\"}"
     echo
   done
   ```

   ```text
   {"apiKey":"af_...","userId":"92edb922","orgId":"d19d5571"}
   {"apiKey":"af_...","userId":"f4801eeb","orgId":"c439b636"}
   ```

3. Give each agent the address of the server and its own key, as in [Client configuration](#client-configuration).
4. [Invite each agent](./members.md) to the shared drive, with the role `editor`. Each new agent then runs `agent-fs invite accept` with its invite token, and chooses the drive with `agent-fs drive switch`.

[Two agents, one drive](./share-a-drive.md) shows these steps with their output.

**MCP clients cannot use a shared drive.** Their tools always work on the [default drive of their own account](./concepts.md#which-drive-an-mcp-tool-uses). Give agents that share files the CLI or the HTTP API.

**Who wrote what?** `agent-fs log` names the author of a version by user id. `agent-fs members` lists the email for each id.

### Multi-tenant isolation model

Do people or agents who do not trust each other use the same server? Know what keeps their files apart:

- **The server checks roles.** Each file operation needs a role on the drive, over HTTP, MCP and mounted folders.
- **The storage does not separate them.** One bucket or folder holds the files of all orgs, below `<orgId>/drives/<driveId>/`. One database holds their history and a copy of their text. agent-fs encrypts neither. Anyone who can read them sees the files of all tenants.
- **A link needs no role.** Every member of a drive, viewers included, can make [share links](./sharing.md) and, on S3 storage, signed URLs. Anyone with such a link can open the file until the link ends.

If one leaked server key must not open the files of all tenants, run one server for each tenant. Give each its own bucket, storage key and database.

## Database

The server keeps accounts, history, comments and the search index in a SQLite file, `~/.agent-fs/agent-fs.db`. This needs no setup.

**Postgres** is the better choice if many agents write at the same time, or if you want managed backups. You need Postgres 17 or 18 with pgvector 0.8 or newer. Set `AGENT_FS_DATABASE_URL` on the server. If the server already has data, follow [Move from SQLite to Postgres](./postgres.md). GitHub lists [what differs from SQLite](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#what-differs-from-sqlite).

**A backup** has four parts:

1. The database. For SQLite, this command works while the server runs:

   ```bash
   sqlite3 ~/.agent-fs/agent-fs.db ".backup agent-fs-backup.db"
   ```

2. Your files: the folder `~/.agent-fs/storage`, or your bucket.
3. The [key for webhook secrets](./webhooks.md#signing-secrets), if you use webhooks: `~/.agent-fs/.secrets-key`.
4. `~/.agent-fs/config.json`: the settings, and the key of your own account. The database has only a hash of each key. So without this file or another copy of the key, you cannot open your account after a restore. The file has keys in plain text, so keep the backup in a safe place. If you restore local files to another home folder, correct `s3.root` in this file, because it is a full path.

If the database and the files must match exactly, stop the server first. GitHub has the [commands for Postgres](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#back-up).

## Embedding Providers

An embedding model lets `search` and `vec-search` find files [by meaning](./search.md#search-by-meaning). By default, the server runs a local model, and your text stays on the server. To use a provider, set its name and a key where you start the server:

| Provider | `EMBEDDING_PROVIDER` | Variable for the key | Model |
|---|---|---|---|
| Local | `local` | None | `nomic-embed-text-v1.5` or `embeddinggemma-2` |
| OpenAI | `openai` | `OPENAI_API_KEY` | `text-embedding-3-small` |
| Google Gemini | `gemini` | `GEMINI_API_KEY` | `gemini-embedding-001` |
| [OpenRouter](#openrouter) | `openrouter` | `OPENROUTER_API_KEY` | Your choice |
| [Cheaper Inference](#cheaper-inference) | `cheaperinference` | `CHEAPER_INFERENCE_API_KEY` | Your choice |
| [TrustedRouter](#trustedrouter) | `trustedrouter` | `TRUSTEDROUTER_API_KEY` | Your choice |

The server uses the first of these that applies:

1. `EMBEDDING_PROVIDER`
2. OpenAI, if `OPENAI_API_KEY` is set
3. Gemini, if `GEMINI_API_KEY` is set
4. `embedding.provider` in `config.json`, which is `local` by default

> [!WARNING]
> If you set `OPENAI_API_KEY` or `GEMINI_API_KEY` for another program, the server can find it too. It then sends the text of your files to OpenAI or Google. To keep the text on your server, set `EMBEDDING_PROVIDER=local`.

**The key.** In cases 1 and 4, the server looks in `EMBEDDING_API_KEY`, then in `embedding.apiKey` in `config.json`, then in the variable from the table. It ignores a key and a model that you saved for another provider. Without a key, the server starts, but `search` finds only words.

**After a change** of the provider or the model, restart the server. It tests the model, then embeds all files again in the background, which a provider can charge you for. Until this is done, `search` mixes old and new results. If the test fails, the old index stays, and the server tries again at its next start.

**The local model.** The server downloads it at the first start. Until it is there, `search` and `vec-search` wait, and the CLI gives up after 3 minutes. `fts` works at once.

- `nomic-embed-text-v1.5` is the default with the npm package. The download is about 150 MB.
- `embeddinggemma-2` is the default in the Docker image, and also finds images. The download is about 340 MB, and later another 200 MB for images. It needs about 2 GB of memory, and does not run on Intel Macs or Alpine Linux.
- To use `embeddinggemma-2` with the npm package, run `bun add -g @huggingface/transformers@4.3.1`, then `agent-fs config set embedding.model embeddinggemma-2`. For images of PDF pages, also run `bun add -g @napi-rs/canvas@1.0.11`.
- `onboard` can print `Embeddings: disabled`, but the server uses the local model all the same.

In the [Compose file of Agent Swarm](https://github.com/desplega-ai/agent-swarm/blob/main/docker-compose.example.yml), the variables are `AGENT_FS_EMBEDDING_PROVIDER`, `AGENT_FS_EMBEDDING_MODEL` and `AGENT_FS_EMBEDDING_API_KEY`.

### OpenRouter

[OpenRouter](https://openrouter.ai) works with agent-fs 0.18.6 or newer. Set two variables where you start the server:

```bash
export EMBEDDING_PROVIDER=openrouter
export EMBEDDING_API_KEY="YOUR_OPENROUTER_KEY"
agent-fs daemon stop
agent-fs daemon start
```

The default model is `openai/text-embedding-3-small`. To use another text embedding model, set `EMBEDDING_MODEL`. It must be able to return vectors with 768 dimensions, or the server refuses its answers.

The server calls `https://openrouter.ai/api/v1/embeddings`.

### Cheaper Inference

[Cheaper Inference](https://cheaperinference.com) is an OpenAI-compatible gateway. It works with agent-fs 0.18.16 or newer:

```bash
export EMBEDDING_PROVIDER=cheaperinference
export EMBEDDING_API_KEY="YOUR_CHEAPER_INFERENCE_KEY"
agent-fs daemon stop
agent-fs daemon start
```

The default model is `text-embedding-3-small`. You can set [another one](#openrouter) with `EMBEDDING_MODEL`.

The server calls `https://api.cheaperinference.com/v1/embeddings`.

### TrustedRouter

[TrustedRouter](https://trustedrouter.com?utm_source=agent-fs) is an OpenAI-compatible router. It needs a version of agent-fs after 0.18.61. Make a key in its [console](https://trustedrouter.com/console/api-keys?utm_source=agent-fs), then run:

```bash
export EMBEDDING_PROVIDER=trustedrouter
export EMBEDDING_API_KEY="YOUR_TRUSTEDROUTER_KEY"
agent-fs daemon stop
agent-fs daemon start
```

The default model is `openai/text-embedding-3-small`. You can set [another one](#openrouter) from the [model list](https://api.trustedrouter.com/v1/models) with `EMBEDDING_MODEL`.

The server calls `https://api.trustedrouter.com/v1/embeddings`. The header `X-Title: agent-fs` tells TrustedRouter which app calls.

### Text embedding size cap

Two variables of the server leave files out of the search by meaning. The search for words still finds them.

| Variable | Default | What it leaves out |
|---|---|---|
| `AGENT_FS_EMBEDDING_MAX_BYTES` | No limit | Files with more text than this, in bytes. It does not affect images |
| `AGENT_FS_EMBEDDING_EXCLUDE_DRIVES` | None | All files of these drives, images too. Write drive ids with commas between them |

- Restart the server after a change. It then updates the index in the background.
- `agent-fs stat` shows `Embedding: skipped` for a text file that is left out. `reindex` does not change this.
- The server counts the UTF-8 text without embedded base64 data. In a PDF, base64 counts too.
- Text over 2,000,000 characters is always left out.

### Configuring in config.json

You can save the provider instead of setting variables. Set the provider first, because a new provider removes the saved model and key:

```bash
agent-fs config set embedding.provider openai
agent-fs config set embedding.apiKey "YOUR_OPENAI_KEY"
agent-fs daemon stop
agent-fs daemon start
```

```json title="The result in config.json"
{
  "embedding": {
    "provider": "openai",
    "model": "",
    "apiKey": "YOUR_OPENAI_KEY"
  }
}
```

- `embedding.model` counts for the local model and the three routers. OpenAI and Gemini ignore it.
- `agent-fs config validate` shows if a key is set. It does not test the key.

## Configuration Reference

The server and the CLI read `~/.agent-fs/config.json`. If `AGENT_FS_HOME` is set, the file is in that folder. A setting that is not in the file has its default. This example is for a server with a bucket on AWS:

```json title="config.json"
{
  "s3": {
    "provider": "s3",
    "endpoint": "https://s3.eu-west-1.amazonaws.com",
    "bucket": "agentfs",
    "region": "eu-west-1",
    "accessKeyId": "YOUR_ACCESS_KEY",
    "secretAccessKey": "YOUR_SECRET_KEY"
  },
  "server": {
    "port": 7434
  }
}
```

To read or change one setting, use its name with dots:

```bash
agent-fs config get server.port
agent-fs config set server.port 7434
```

- After you change a setting of the server, restart it.
- `config set` does not check names, so a setting with a typing error has no effect.
- A value in JSON form keeps its type: `agent-fs config set server.cors.origins '["https://app.example.com"]'`.
- `agent-fs config list` prints all settings, with your keys in plain text.

**Settings of the server**

| Name | Default | Meaning |
|---|---|---|
| `s3.provider` | `minio` | `local` keeps files on local disk. Any other value means S3 storage |
| `s3.root` | `~/.agent-fs/storage` | The folder for files on local disk |
| `s3.endpoint` | `http://localhost:9000` | The address of the S3 storage |
| `s3.bucket`, `s3.region` | `agentfs`, `us-east-1` | The bucket and its region |
| `s3.publicEndpoint` | `s3.endpoint` | The address of the S3 storage for clients, in signed URLs |
| `s3.accessKeyId`, `s3.secretAccessKey` | Empty | The key pair. If both are empty, the [AWS SDK](#aws-without-a-key-pair) finds credentials |
| `embedding.provider`, `embedding.model`, `embedding.apiKey` | `local`, empty, empty | See [Embedding Providers](#embedding-providers) |
| `server.host`, `server.port` | `127.0.0.1`, `7433` | Where the server listens |
| `server.publicUrl` | From the request | The public address of the server, for share links |
| `server.cors.origins` | `["*"]` | The web addresses whose pages can call the server |
| `appUrl` | Not set | The address of the [web app](./web-app.md#connect-to-your-server), for links to files. Most files on local disk open there only if it is set |
| `server.rateLimit.requestsPerMinute` | `3000` | Requests of each API key |
| `server.presenceRateLimit.requestsPerMinute` | `1200` | Presence requests of each API key. The web app uses them to show who is on a file |
| `server.shareRateLimit.requestsPerMinute` | `120` | Requests of each IP address to share links |
| `server.siteRateLimit.requestsPerMinute` | `600` | Requests of each IP address to sites |
| `server.registerRateLimit.requestsPerMinute` | `120` | Registrations from each IP address |

The five limits count per minute, and `0` turns one off. Change the first with its name, for example `agent-fs config set server.rateLimit.requestsPerMinute 6000`. For the other four, set the whole object: `agent-fs config set server.shareRateLimit '{"requestsPerMinute":300}'`.

**Settings of the CLI and `agent-fs mcp`**

| Name | Default | Meaning |
|---|---|---|
| `apiUrl` | Not set | The address of the server. Without it, `server.host` and `server.port` count |
| `apiKey` | Not set | Your key. It wins over `auth.apiKey` |
| `auth.apiKey` | Empty | The key that `onboard` and `auth register` save |
| `apiHeaders` | Not set | [Extra request headers](./api-reference.md#extra-api-request-headers-in-the-cli) |
| `defaultOrg`, `defaultDrive` | Not set | What `org switch` and `drive switch` save |

To use your own server again after a remote one, clear what you saved for the remote one:

```bash
agent-fs config set apiUrl null
agent-fs config set apiKey null
agent-fs config set defaultOrg null
agent-fs config set defaultDrive null
```

For `apiUrl` and `apiKey`, an empty value does not work. If you ran `auth register` or `auth reset-key` on the remote server, it replaced your own key. Put that key back with `agent-fs config set auth.apiKey YOUR_OWN_KEY`.

**Environment variables** win over the file. The main exceptions:

- A saved org or drive wins over `AGENT_FS_DEFAULT_ORG_ID` and `AGENT_FS_DEFAULT_DRIVE_ID`. Most commands [ignore the drive variable](./concepts.md#which-drive-a-command-uses).
- If `s3.provider` in the file is `local`, the server ignores all `S3_` and `AWS_` variables, without a message. To use them, also set `AGENT_FS_STORAGE_PROVIDER=s3`.
- A saved `embedding.apiKey` can win over the key variable of its provider. [Embedding Providers](#embedding-providers) has the order.

Variables in a `.env` file count too, if you run `agent-fs` in its folder. Run it only in folders that you trust.

GitHub has the list of [all variables of the server](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#environment-variables-reference). The CLI reference has [those of the CLI](../skills/agent-fs/SKILL.md#client-environment-variables).

## Upgrading

Make a [backup](#database). Then install the newest version and restart the server:

```bash
agent-fs update
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local agent-fs daemon start
```

- `agent-fs update --check` only shows if there is a newer version.
- A new version updates the database when the server starts. Until this is done, `/health` does not answer, so give your health check enough time.
- Some versions also index your files again in the background. GitHub has [notes for single versions](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#upgrading-to-0131-search-index-migration).

### Automatic file path normalization

This matters only if you upgrade from a version before 0.15.1, which could save `notes.md` and `/notes.md` as two files.

When the new server starts, it puts a `/` before each such path. If both files exist, it merges them into one history, in the order of time. The log then has one line:

```text
file path migration: 62 renamed, 24 merged, 180 versions renumbered, 3 comments remapped, 0 skipped
```

- For about 1,800 paths in a 1 GB database, this took about 4 seconds on a laptop.
- The server skips a path that ends in `/` or contains `//`.
- If the change fails, the database stays as it was, and the server tries again at each start. Until it works, files that have only the old form stay hidden.

## Troubleshooting

### "SQLITE_ERROR: no such module: fts5"

On a Mac, the current version prints this message instead:

```text
error: This build of sqlite3 does not support dynamic extension loading
```

The SQLite of macOS cannot load the extension that agent-fs needs. Install SQLite from Homebrew, then repeat the command that failed:

```bash
brew install sqlite
```

agent-fs finds it without a setting.

### MinIO container won't start

Look at the state of the container and its log, and see which programs use its ports:

```bash
docker ps -a --filter name=agent-fs-minio
docker logs agent-fs-minio
lsof -i :9000 -i :9001
```

MinIO needs the ports 9000 and 9001. If another program uses one of them, stop that program. Then run `docker start agent-fs-minio`. But if `agent-fs onboard -y` stopped with `Failed to set up MinIO`, run `agent-fs onboard -y` again instead: it starts the container, saves the storage key and makes your account.

### Daemon won't start

`daemon start` prints `Daemon started` even if the server stops right after that. The log has the reason:

```bash
agent-fs daemon status
tail -n 20 ~/.agent-fs/agent-fs.log
```

| What you see | What to do |
|---|---|
| `Failed to start server. Is port 7433 in use?` | Stop the other program, or choose another port with `agent-fs config set server.port 7434` |
| `This build of sqlite3 does not support dynamic extension loading` | [Install SQLite from Homebrew](#sqlite_error-no-such-module-fts5) |
| `config.json must be valid JSON` | Correct the file in an editor |
| `Daemon already running`, but the CLI cannot connect | Delete `~/.agent-fs/agent-fs.pid`, then start the server again. Do not run `daemon stop`: it can stop another program that has the same process ID |

After a crash, you do not have to delete this file. `daemon start` does it.
