# Observability (OpenTelemetry)

agent-fs can export traces and metrics to any OTLP/HTTP backend, such as SigNoz, Grafana Tempo, Honeycomb, or an OpenTelemetry Collector. It is off by default. It is not the [anonymous usage data](telemetry.md): this data goes only to the endpoint you set.

## Turn it on

Set the endpoint in the environment of the server and restart it:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
# If your backend needs a key:
OTEL_EXPORTER_OTLP_HEADERS="signoz-ingestion-key=<key>"
```

The server prints `[OTel] enabled for agent-fs-api`. Without the endpoint, the server and the CLI never load the OpenTelemetry SDK.

That line does not prove that the data arrives: a failed export, for example with a wrong key, is silent. Set `OTEL_LOG_LEVEL=error` to log it.

The CLI and `agent-fs mount` on macOS read the same variables. With the endpoint set, the CLI loads the SDK for each command that calls the API, and waits up to 1.5 s for the export before it exits. `agent-fs mcp` and the Linux mount helper export nothing themselves.

| Variable | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | _(unset: off)_ | Base URL of the OTLP/HTTP receiver. The exporter adds `/v1/traces` and `/v1/metrics`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | _(unset)_ | Comma-separated `name=value` headers for the receiver. |
| `OTEL_SERVICE_NAME` | `agent-fs` | Base service name. The server reports `<base>-api`, the CLI and the mount report `<base>`. |
| `OTEL_RESOURCE_ATTRIBUTES` | _(unset)_ | Comma-separated `key=value` resource attributes. `service.namespace` is `agent-fs` unless you set it here. |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | Milliseconds between two metric exports. |
| `OTEL_METRICS_EXPORTER` | `otlp` | `none` turns the metrics off, for a backend that takes only traces. |
| `OTEL_TRACE_DB_STATEMENTS` | _(unset: off)_ | `true` adds one span per SQL statement. A request can run hundreds, so turn it on to look into one problem. |

The other standard SDK variables, such as `OTEL_TRACES_SAMPLER` and `OTEL_SDK_DISABLED`, work too.

## Traces across services

agent-fs uses [W3C Trace Context](https://www.w3.org/TR/trace-context/), so a request can be part of a trace that started in another service.

- **HTTP and `/mcp`**: send a `traceparent` header (and `tracestate`, if you have one). The server continues that trace once the API key is accepted.
- **CLI and `agent-fs mcp`**: set `TRACEPARENT` (and `TRACESTATE`) in the environment. Both send them as headers on every API request, even when telemetry is off on that machine.

```bash
TRACEPARENT=00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01 agent-fs cat /notes.md
```

```text
your span (00f067aa0ba902b7)
└─ POST /orgs/{orgId}/ops      agent-fs-api, agentfs.op=cat
   └─ op cat
      └─ storage getObject
```

With `OTEL_EXPORTER_OTLP_ENDPOINT` set for the CLI too, a `cli cat` span of the service `agent-fs` sits between your span and the server's.

The caller decides whether the trace is sampled: with the default sampler, a `traceparent` that ends in `-00` exports nothing.

Public routes (`/share`, `/site`, `/invites`, `/orgs/{orgId}/public`, `/auth/register`) and requests with a rejected key ignore the caller's headers and start their own trace. agent-fs never sends trace headers to storage, webhook receivers, or embedding providers, and the CLI does not follow a redirect with them.

## What is traced

| Span | Notes |
|---|---|
| `{METHOD} {route}` | One per request, named by route template. It covers the time until the response starts, not the streaming of a body. Status 500 and above marks it failed. |
| `op {name}` | One per operation, for example `op write`. An upload to `/raw` is `op write-raw`. |
| `storage {call}` | One per call to S3 or the local storage, for example `storage getObject`, with the provider and the size. |
| `search fts`, `search vector` | One per index query. `agentfs.search.queue_ms` is the wait for the search worker, `agentfs.search.scan_ms` the scan itself. |
| `embedding {call}` | One per call to the embedding provider, with the number of inputs. |
| `embedding index`, `webhook deliver` | Background work. Each one starts its own trace. |
| `ipc {call}` | One per call from the Linux mount over the local socket. |
| `cli {command}` | One per API request that the CLI sends. |
| `{OPERATION} {table}` | One per SQL statement in a request or a job, only with `OTEL_TRACE_DB_STATEMENTS=true`. |

`/health`, `/ready`, presence, the event stream, and CORS preflights have no spans.

## Metrics

Only the server exports metrics.

| Metric | Unit | Labels |
|---|---|---|
| `http.server.request.duration` | s | method, route, status |
| `agentfs.op.duration` | ms | `agentfs.op` |
| `agentfs.storage.call.duration` | ms | `agentfs.operation`, `agentfs.storage.provider` |
| `agentfs.search.duration` | ms | `agentfs.search.kind` |
| `agentfs.embedding.call.duration` | ms | `agentfs.operation`, `agentfs.embedding.provider` |
| `agentfs.db.statement.duration` | ms | `db.operation`, `db.sql.table` |
| `agentfs.embedding.queue.depth` | jobs | |
| `nodejs.eventloop.delay.{min,max,mean,p50,p90,p99}` | s | |

The duration metrics are histograms, and a failed call also has `error.type`. A blocked event loop shows up in `nodejs.eventloop.delay`, not in the spans: a request that waits for the loop has not started its span yet. SQL that runs inside the search workers is part of `agentfs.search.duration`, not of the statement metric.

## What is never exported

File content, API keys, share and invite tokens, passwords, request bodies, query strings, search queries, SQL parameters, storage keys, and webhook addresses. An error exports its type and stack frames, not its message, because a message can quote a file. Look up the message in the server log.

File paths are exported: `url.path` on the `/files/` routes contains the path of the file. So are the host name, machine ID, and operating system of the server, as resource attributes.
