import type { Span, Tracer } from "@opentelemetry/api";
import type { NodeSDK } from "@opentelemetry/sdk-node";
import { AgentFSError } from "./errors.js";
import type { Attributes, OtelSpan, SpanOptions } from "./otel.js";
import { loadSecrets, scrubSecrets } from "./secret-scrubber.js";
import { VERSION } from "./version.js";

// Loaded by ./otel only when OTEL_EXPORTER_OTLP_ENDPOINT is set. The packages load
// inside boot(): the CLI ships as one file, and Bun hoists a static import of an
// external package to the top of that file, even from a lazily imported module.

let api: typeof import("@opentelemetry/api");
let tracer: Tracer;
let sdk: NodeSDK | undefined;

/** Errors the server or its backends caused. Other AgentFSErrors are the caller's, so the span is not failed. */
const FAULT_CODES = new Set(["STORAGE_UNAVAILABLE", "EMBEDDING_PROVIDER_ERROR", "INDEXING_IN_PROGRESS"]);

function parseResourceAttributes(value = process.env.OTEL_RESOURCE_ATTRIBUTES): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const pair of (value ?? "").split(",")) {
    const eq = pair.indexOf("=");
    const key = pair.slice(0, Math.max(eq, 0)).trim();
    const raw = pair.slice(eq + 1).trim();
    if (!key || !raw) continue;
    try {
      attributes[key] = decodeURIComponent(raw);
    } catch {
      attributes[key] = raw;
    }
  }
  return attributes;
}

/** `<base>-api` for the server, `<base>` for the CLI and the mount, so one shared env var keeps them apart. */
export function resolveServiceName(role: "api" | "cli"): string {
  const base = process.env.OTEL_SERVICE_NAME || "agent-fs";
  return role === "api" ? `${base}-api` : base;
}

export async function boot(role: "api" | "cli"): Promise<void> {
  const [otelApi, { OTLPTraceExporter }, { hostDetector, osDetector, resourceFromAttributes }, { NodeSDK }] =
    await Promise.all([
      import("@opentelemetry/api"),
      import("@opentelemetry/exporter-trace-otlp-http"),
      import("@opentelemetry/resources"),
      import("@opentelemetry/sdk-node"),
    ]);
  api = otelApi;
  // Here, not on the first span: a config it cannot read turns telemetry off, not a request into a 500.
  loadSecrets();
  const configured = parseResourceAttributes();
  const environment = configured["deployment.environment"] || process.env.NODE_ENV || "development";
  sdk = new NodeSDK({
    resource: resourceFromAttributes({
      "service.namespace": "agent-fs",
      "service.instance.id": crypto.randomUUID(),
      "deployment.environment": environment,
      env: environment,
      ...configured,
      "service.name": resolveServiceName(role),
      "service.version": VERSION,
      "agentfs.service.role": role,
    }),
    // Not the default list. envDetector would put OTEL_SERVICE_NAME back over the
    // per-role name, and processDetector exports the command line, which can hold
    // file content (`write --content`) and keys.
    resourceDetectors: [hostDetector, osDetector],
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [],
  });
  sdk.start();
  tracer = api.trace.getTracer("agent-fs", VERSION);
}

export async function shutdown(): Promise<void> {
  await sdk?.shutdown();
  sdk = undefined;
  for (const global of [api.trace, api.context, api.propagation, api.metrics, api.logs]) global.disable();
}

const MAX_ATTRIBUTE_CHARS = 1024;

function cleanAttributes(attributes: Attributes = {}): Record<string, string | number | boolean> {
  const cleaned: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) cleaned[key] = typeof value === "string" ? scrubSecrets(value).slice(0, MAX_ATTRIBUTE_CHARS) : value;
  }
  return cleaned;
}

/**
 * The frames of a stack, without the message in front of them: it can quote file
 * content, a path or SQL parameters, and its lines can look like frames. A stack
 * that does not start with the message as it is now has no part known to be safe.
 */
function stackFrames({ stack, message }: Error): string | undefined {
  const type = typeof stack === "string" ? /^[\w$.]+: /.exec(stack) : null;
  if (!type || !stack!.startsWith(`${message}\n`, type[0].length)) return undefined;
  const frames = stack!.slice(type[0].length + message.length + 1).split("\n");
  return frames.filter((line) => /^\s+at /.test(line)).join("\n");
}

function recordError(span: Span, error: unknown): void {
  const { name, code } = (error ?? {}) as { name?: string; code?: unknown };
  const type = typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : (name ?? "Error");
  span.setAttribute("error.type", type);
  if (error instanceof AgentFSError && !FAULT_CODES.has(error.code)) return;
  span.setStatus({ code: api.SpanStatusCode.ERROR });
  if (!(error instanceof Error)) return;
  // The message stays in the server log.
  span.recordException({ name: type, message: "", stack: stackFrames(error) });
}

export async function withSpan<T>(
  name: string,
  fn: (span: OtelSpan) => Promise<T>,
  { kind, attributes, startTime, parent }: SpanOptions = {},
): Promise<T> {
  const context =
    parent === undefined
      ? api.context.active()
      : parent === null
        ? api.ROOT_CONTEXT
        : api.propagation.extract(api.ROOT_CONTEXT, {
            traceparent: parent.get("traceparent") ?? undefined,
            tracestate: parent.get("tracestate") ?? undefined,
          });
  const span = tracer.startSpan(
    name,
    {
      kind: kind && api.SpanKind[kind === "server" ? "SERVER" : "CLIENT"],
      attributes: cleanAttributes(attributes),
      startTime,
    },
    context,
  );
  try {
    return await api.context.with(api.trace.setSpan(context, span), () =>
      fn({
        setAttributes: (more) => void span.setAttributes(cleanAttributes(more)),
        recordError: (error) => recordError(span, error),
      }),
    );
  } catch (error) {
    recordError(span, error);
    throw error;
  } finally {
    // Explicit, because the SDK falls back to whole milliseconds when a start time was given.
    span.end(performance.now());
  }
}

export function setActiveSpanAttributes(attributes: Attributes): void {
  api.trace.getActiveSpan()?.setAttributes(cleanAttributes(attributes));
}
