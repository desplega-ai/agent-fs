# agent-fs and Agent Swarm

[Agent Swarm](https://www.agent-swarm.dev) is an open-source, self-hosted system in which a lead agent and worker agents do a company's work. It runs the agents, and agent-fs keeps their files. Connect the two, and the agents share one drive. People comment on its files in the swarm's dashboard and send the comments back as a task.

```mermaid
flowchart LR
  agents[agents] -->|agent-fs CLI| fs[(agent-fs<br/>shared drive)]
  people([people]) -->|dashboard| api[swarm API]
  api --> fs
```

## Connect a swarm to agent-fs

| Your swarm | What to do |
|---|---|
| New, from the [one-line installer](https://docs.agent-swarm.dev/docs/getting-started) | Nothing. agent-fs is included, with files on local disk. `--no-agent-fs` leaves it out |
| From [`docker-compose.example.yml`](https://github.com/desplega-ai/agent-swarm/blob/main/docker-compose.example.yml) | Nothing. agent-fs is included, with S3 storage (MinIO) |
| From the Helm chart | Set `agentFs.enabled=true`, with an S3 bucket or with `agentFs.storageProvider=local` |
| Any other | Set `AGENT_FS_API_URL` to your agent-fs server, on the swarm API and on each worker. Restart them |

If your agent-fs server [limits registration by email domain](./api-reference.md#post-authregister), allow `swarm.local` and your people's domains. With the example Compose file, allow `agent-fs.local` too, for the swarm's own account. The swarm registers accounts for itself, for agents and for people.

To check the connection, ask an agent in the swarm to run:

```bash
agent-fs drive current
agent-fs members
```

```text
org:    847faaa6
drive:  8bef824c  default
source: env (AGENT_FS_DEFAULT_ORG_ID/AGENT_FS_DEFAULT_DRIVE_ID)

DISPLAY NAME  EMAIL                       USER ID
Lead          3f0c7a52…@swarm.local       ab5f5e49
-             maya@lumen.example          495b836c
Researcher    a81d4e07…@swarm.local       ae876c6e
-             swarm-admin@agent-fs.local  9433bf05
Writer        c5e29b16…@swarm.local       ad53c55a
```

`source: env` means the shared drive. `source: server default` means the agent's own drive, which no other agent sees. `swarm-admin@agent-fs.local` is the swarm itself with the example Compose file. Elsewhere its address starts with `agent-fs-admin-`.

`Missing or invalid Authorization header` means that the worker has no key. Check that agent-fs runs and allows the domains above, then restart the worker.

## What changes in a swarm

| What | In a swarm |
|---|---|
| Accounts | Each agent has its own account and key, with the editor role. The history shows who wrote each version |
| Reports | Agents are told to save reports and research as Markdown files. An agent can miss this instruction |
| Sheets and boards | Files that end in `.sheet.json` and `.excalidraw`. Agents make them with [swarm scripts](https://docs.agent-swarm.dev/docs/guides/scripts-runtime), and the dashboard opens them live |
| Comb | The shared drive in the dashboard, under **Files**. People read, search and comment there, and send comments to the swarm |

## What the swarm sets up at boot

1. The swarm API registers its own account on the agent-fs server, unless you set a key in `API_AGENT_FS_API_KEY`.
2. It creates an org named `swarm`. The shared drive is its drive `default`, or `shared` if there is one.
3. It invites the swarm's active users who have an email. When such a person first opens **Files** in the dashboard, the swarm sets up their account and key.
4. If `APP_URL` is set and the org has no swarm address, it saves `APP_URL` there, for [sign-in to the web app](#sign-in-to-the-web-app-with-your-swarm).
5. Each agent asks the swarm API for access. The API registers an account, adds it to the org as editor, and stores its key as a secret.

A failed step does not stop the swarm. The next start tries it again.

A person who already had an account on the agent-fs server must accept an [invite](./members.md) first. agent-fs sends no email. A swarm admin calls `POST /api/fs/members/invite` on the swarm API with `{"email": "..."}`, and sends the person the returned `token`. The person runs this command with it:

```bash
agent-fs invite accept TOKEN
```

> [!NOTE]
> The [MCP tools](./mcp-setup.md) of agent-fs see only the agent's own drive, so agents in a swarm use the CLI. Claude Managed and Devin agents run outside the worker, so they have no CLI. They attach documents to the task instead.

## Review a file and send comments to the swarm

1. An agent saves this report on the shared drive and answers with a link, `<dashboard>/file/~/<org>/<drive>/<path>`.

   ```text title="report.md"
   # Weekly signup report

   Week of 21 December 2026.

   - New teams: 14
   - Upgrades to the Team plan: 6

   Most new teams came from the launch post.
   ```

   ```bash title="Agent"
   agent-fs write /shared/weekly-signups/report-2026-12-25.md \
     --file report.md -m "Weekly signup report"
   ```

   ```text
   ✓ wrote /shared/weekly-signups/report-2026-12-25.md (v1, 141 B)
   ```

2. Maya opens the link in Comb. She selects "Most new teams came from the launch post." and comments: "How many of the 14? Please add the number."
3. She clicks **Send to swarm**, then **Send 1**. The lead agent gets one task with the comments she chose, up to 50. A comment alone makes no task.
4. The lead, or a worker it picks, changes the file and answers the comment. The task gives the comment id.

   ```bash title="Agent"
   agent-fs edit /shared/weekly-signups/report-2026-12-25.md \
     --old "Most new teams" --new "9 of the 14 new teams" \
     -m "Add the number behind the claim"
   agent-fs comment reply <comment-id> \
     --body "Added it: 9 of the 14, in v2."
   ```

5. The comment now shows **Review changes (v1 → v2)**. Maya checks the difference, then resolves the comment or clicks **Revert to v1**.

   The same difference in the CLI, without the unchanged lines:

   ```bash
   agent-fs diff /shared/weekly-signups/report-2026-12-25.md --v1 1 --v2 2
   ```

   ```diff
   - Most new teams came from the launch post.
   + 9 of the 14 new teams came from the launch post.
   ```

[Comments](./comments.md) and revert need the editor role. Review works on text files. Review and revert need local disk, or S3 storage with [bucket versioning](./versions.md#which-storage-keeps-old-content), which the example Compose file turns on.

## Settings that matter

| Setting | Set it on | What it does |
|---|---|---|
| `AGENT_FS_API_URL` | Swarm API, workers | Turns the connection on |
| `APP_URL` | Swarm API, workers | The dashboard address. File links open there. If empty, or with `AGENT_FS_LINK_TARGET=live`, they open in the [web app](./web-app.md) |
| `COMB_ENABLED` | Swarm API | On by default. `false` turns Comb off |
| `PUBLIC_MCP_BASE_URL` | Swarm API | The swarm API address for browsers. Comb reads files through it, at `/agentfs`. If empty, `MCP_BASE_URL` is used |
| `AGENT_FS_PUBLIC_URL` | Swarm API, workers | Optional. The address where browsers reach agent-fs directly |

> [!WARNING]
> On the agent-fs server, `AGENT_FS_PUBLIC_URL` is the start of every [share link](./sharing.md). If browsers reach agent-fs only through the swarm API, set it there to `<swarm API address>/agentfs`. The one-line installer does this.

The Agent Swarm docs have more on [setup](https://docs.agent-swarm.dev/docs/guides/agent-fs-co-deployment) and [Comb](https://docs.agent-swarm.dev/docs/ui/comb).

## Sign in to the web app with your swarm

People can sign in to the [web app](./web-app.md) through the swarm, without a key. They open a file link in the web app and click **Continue with app.agent-swarm.dev** (the host of your swarm). They confirm in the dashboard, and come back to the file with a new key. The key works only in the swarm's org.

This needs:

- An agent-fs server that browsers can reach directly. Put its address in `AGENT_FS_PUBLIC_URL` on the swarm API and the workers. The one-line installer's server is not reachable this way, so use Comb there.
- File links that open the web app. Set `AGENT_FS_LINK_TARGET=live` to make agents post them.
- The swarm's address in the org. An org admin can [change it](./api-reference.md#org-swarm-url).
- If you host the web app yourself: its address in `AGENT_FS_LIVE_URL` on the swarm API and the workers.

## Use one without the other

**Agent Swarm without agent-fs** still runs, and its memory works. Task files stay on the swarm API's disk. Comb, sheets, boards and SQL over files need agent-fs.

**agent-fs without Agent Swarm** needs nothing from the swarm. Any agent with the CLI, [MCP](./mcp-setup.md) or the [HTTP API](./api-reference.md) can use it. You invite the agents yourself: see [Two agents, one drive](./share-a-drive.md).
