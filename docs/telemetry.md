# Telemetry

agent-fs sends a small amount of anonymous usage data. We use it to see how many installs are active and which versions and backends people run. It never contains your files, file paths, file content, names, emails, hostnames, or keys.

Telemetry is on by default. You can turn it off at any time (see [Opt out](#opt-out)).

## What the server sends

Only the agent-fs server (the local daemon or a hosted server) sends events. The CLI process and the MCP bridge send nothing directly.

| Event | When | Properties |
|-------|------|------------|
| `server.started` | Each time the server starts. It counts the files in the background first, so the event leaves later but carries the start time | Counts of `users`, `orgs`, `drives`, and `files` (left out if the server stops before the count ends; no event at all if it crashes before that). `storage_provider` (`minio`, `s3`, `r2`, `tigris`, `local`, or `other`). `embedding_provider` (`local`, `openai`, `gemini`, or `other`). `os`, `arch`. |
| `server.heartbeat` | Every 24 hours while the server runs | The same properties as `server.started`, plus the number of successful operations since the last heartbeat: `ops_total` and one `ops_<name>` count per operation (for example `ops_write`, `ops_search`). On graceful shutdown (SIGTERM/SIGINT) the server sends one more `server.heartbeat` with `shutdown: true` if any operations were counted since the last one, so restarts do not drop counts. That one repeats the last `files` count. The shutdown send waits at most 1.5 seconds. |

Every event also carries `version` (the agent-fs version) and `is_cloud` (`true` only on servers that the agent-fs team hosts). Event metadata holds only `transport`, `schema_version`, `environment` (`production`, or `test` under test runners), and `is_cloud`. Set `DESPLEGA_TELEMETRY_ENV` to override `environment`.

## What the live UI sends

The hosted [web app](./web-app.md) at `live.agent-fs.dev` sends two kinds of data:

- **One `live.session_started` event per browser session.** It holds a random browser ID, `is_cloud`, `version` and `entry_route`. `version` is the agent-fs release that the web app was built from. `entry_route` is the route template of the first page, such as `/file/~/:orgId/:driveId/*`.
- **Page views and clicks, through [Plausible](https://plausible.io/data-policy).** Plausible gets each page view, with the time on the page and the scroll depth. It also gets an event for each click on a link to another site, or to a file such as a PDF or CSV. Each submitted form, such as the sign-in form, sends an event too, but never what you typed. The app replaces each address with its route template before it sends it. A link to another site is cut to the name of that site.

Paths, file names, org and drive IDs, API keys and emails are never sent.

A web app that you host yourself has no Plausible script, unless you build it with `VITE_PLAUSIBLE_ANALYTICS=1`.

## How the data stays anonymous

- Each install gets a random ID (`install_` + 16 hex characters) the first time the server starts. The server stores it in `config.json` under `telemetry.installId`. The ID is not derived from your machine, user, or network.
- The web app stores its own random ID (`browser_` + 16 hex characters) in the browser's local storage.
- Events go to `https://proxy.desplega.sh/v1/events`, a Desplega-owned service. It does not store IP addresses.
- Each event is one HTTPS request with a 5 second timeout. A failed request is dropped. Telemetry never blocks or slows an operation.

## Opt out

Set either variable in the server environment and restart the server:

```bash
ANONYMIZED_TELEMETRY=false
# or the cross-tool convention:
DO_NOT_TRACK=1
```

Any `DO_NOT_TRACK` value except empty, `0`, `false`, `no`, or `off` turns telemetry off.

When telemetry is off, the server sends no events and does not create an install ID.

If you host the web app yourself, build it with `VITE_ANONYMIZED_TELEMETRY=false`. The web app sends no `live.session_started` event when the browser has Do Not Track on, and never in development builds.
