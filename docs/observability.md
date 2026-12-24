# Observability (OpenTelemetry)

The agent-fs server can export traces to any OTLP/HTTP backend, such as SigNoz, Grafana Tempo, Honeycomb, or an OpenTelemetry Collector. It is off by default. It is not the [anonymous usage data](telemetry.md): these traces go only to the endpoint you set.

## Turn it on

Set the endpoint in the environment of the server and restart it:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
# If your backend needs a key:
OTEL_EXPORTER_OTLP_HEADERS="signoz-ingestion-key=<key>"
```

The server prints `[OTel] enabled for agent-fs-api`. Without the endpoint, the server and the CLI never load the OpenTelemetry SDK.

| Variable | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | _(unset: off)_ | Base URL of the OTLP/HTTP receiver. The exporter adds `/v1/traces`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | _(unset)_ | Comma-separated `name=value` headers for the receiver. |
| `OTEL_SERVICE_NAME` | `agent-fs` | Base service name. The server reports `<base>-api`. |
| `OTEL_RESOURCE_ATTRIBUTES` | _(unset)_ | Comma-separated `key=value` resource attributes. `service.namespace` is `agent-fs` unless you set it here. |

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
```

The caller decides whether the trace is sampled: with the default sampler, a `traceparent` that ends in `-00` exports nothing.

Public routes (`/share`, `/site`, `/invites`, `/orgs/{orgId}/public`, `/auth/register`) and requests with a rejected key ignore the caller's headers and start their own trace. agent-fs never sends trace headers to storage, webhook receivers, or embedding providers, and the CLI does not follow a redirect with them.

## What is traced

| Span | Notes |
|---|---|
| `{METHOD} {route}` | One per request, named by route template. It covers the time until the response starts, not the streaming of a body. Status 500 and above marks it failed. |
| `op {name}` | One per operation, for example `op write`. An upload to `/raw` is `op write-raw`. |

`/health`, `/ready`, presence, the event stream, and CORS preflights have no spans.

## What is never exported

File content, API keys, share and invite tokens, passwords, request bodies, and query strings. An error exports its type and stack frames, not its message, because a message can quote a file. Look up the message in the server log.

File paths are exported: `url.path` on the `/files/` routes contains the path of the file. So are the host name, machine ID, and operating system of the server, as resource attributes.
