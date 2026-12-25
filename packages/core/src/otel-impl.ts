import { monitorEventLoopDelay } from "node:perf_hooks";
import type { BatchObservableResult, Histogram, Meter, ProxyTracerProvider, Span, Tracer } from "@opentelemetry/api";
import type { NodeSDK } from "@opentelemetry/sdk-node";
import { AgentFSError } from "./errors.js";
import { envFlag, type Attributes, type DurationMetric, type OtelSpan, type SpanOptions } from "./otel.js";
import { loadSecrets, scrubSecrets } from "./secret-scrubber.js";
import { VERSION } from "./version.js";

// Loaded by ./otel only when telemetry is on. The packages load
// inside boot(): the CLI ships as one file, and Bun hoists a static import of an
// external package to the top of that file, even from a lazily imported module.

let api: typeof import("@opentelemetry/api");
let tracer: Tracer;
/** Where a context keeps the `OtelSpan` of the span it is in. */
let handleKey: symbol;
let meter: Meter;
let sdk: NodeSDK | undefined;
let stopEventLoopDelay: (() => void) | undefined;
let histograms = new Map<DurationMetric, Histogram>();
let traceStatements = false;

/** Errors the server or its backends caused. Other AgentFSErrors are the caller's, so the span is not failed. */
const FAULT_CODES = new Set(["STORAGE_UNAVAILABLE", "EMBEDDING_PROVIDER_ERROR", "INDEXING_IN_PROGRESS"]);
/** Answers a caller handles: a missing object, a cancelled read. */
const EXPECTED_ERRORS = new Set(["NotFound", "NoSuchKey", "AbortError"]);

const DURATIONS: Record<DurationMetric, string> = {
  "http.server.request.duration": "Time until the response starts",
  "agentfs.op.duration": "Duration of one operation",
  "agentfs.storage.call.duration": "Duration of one call to the storage backend",
  "agentfs.embedding.call.duration": "Duration of one call to the embedding provider",
  "agentfs.search.duration": "Duration of one index query, the wait for the worker included",
  "agentfs.db.statement.duration": "Duration of one SQL statement",
};
/** Most local reads and statements finish well under a millisecond. */
const MS_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
/** From the semantic conventions for http.server.request.duration. */
const SECOND_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];
/** The attributes with few distinct values. Every other one stays on the span. */
const METRIC_LABELS = [
  "http.request.method", "http.route", "http.response.status_code", "error.type",
  "agentfs.op", "agentfs.operation", "agentfs.storage.provider", "agentfs.embedding.provider", "agentfs.search.kind",
  "db.operation", "db.sql.table",
];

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

type ExportResult = { code: number; error?: Error & { code?: unknown } };
let warnedOfFailure = false;

/** The SDK drops a failed export without a word, so a wrong endpoint or key looks like a working setup. */
function warnOnFailure<T extends { export(items: any, done: (result: ExportResult) => void): void }>(exporter: T): T {
  const send = exporter.export.bind(exporter);
  exporter.export = (items, done) =>
    send(items, (result) => {
      if (result.code !== 0 && !warnedOfFailure) {
        warnedOfFailure = true;
        const reason = [result.error?.code, result.error?.message].filter(Boolean).join(" ");
        console.warn(
          `[OTel] export failed (${scrubSecrets(reason)}). Check OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS. ` +
            "Later failures are not logged. OTEL_LOG_LEVEL=error logs each one.",
        );
      }
      done(result);
    });
  return exporter;
}

export async function boot(role: "api" | "cli"): Promise<void> {
  const [
    otelApi,
    { OTLPTraceExporter },
    { OTLPMetricExporter },
    { hostDetector, osDetector, resourceFromAttributes },
    { PeriodicExportingMetricReader },
    { NodeSDK },
  ] = await Promise.all([
    import("@opentelemetry/api"),
    import("@opentelemetry/exporter-trace-otlp-http"),
    import("@opentelemetry/exporter-metrics-otlp-http"),
    import("@opentelemetry/resources"),
    import("@opentelemetry/sdk-metrics"),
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
    traceExporter: warnOnFailure(new OTLPTraceExporter()),
    // A command is over before a metric says anything.
    metricReaders:
      role === "cli" || process.env.OTEL_METRICS_EXPORTER === "none"
        ? []
        : [
            new PeriodicExportingMetricReader({
              exporter: warnOnFailure(new OTLPMetricExporter()),
              exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL) || 60_000,
            }),
          ],
  });
  sdk.start();
  tracer = api.trace.getTracer("agent-fs", VERSION);
  handleKey = api.createContextKey("agentfs.span");
  meter = api.metrics.getMeter("agent-fs", VERSION);
  warnedOfFailure = false;
  histograms = new Map();
  parsedSql.clear();
  traceStatements = envFlag("OTEL_TRACE_DB_STATEMENTS");
  if (role === "api") startEventLoopDelayGauges();
}

export async function shutdown(): Promise<void> {
  // First, so the final flush still reads the gauges.
  await sdk?.shutdown();
  sdk = undefined;
  stopEventLoopDelay?.();
  for (const global of [api.trace, api.context, api.propagation, api.metrics, api.logs]) global.disable();
}

export async function flush(): Promise<void> {
  const proxy = api.trace.getTracerProvider() as ProxyTracerProvider;
  await (proxy.getDelegate() as { forceFlush?: () => Promise<void> }).forceFlush?.();
}

export function activeTraceHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  api.propagation.inject(api.context.active(), headers);
  return headers;
}

const MAX_ATTRIBUTE_CHARS = 1024;

/** A copy: a JavaScriptCore slice keeps the whole text in memory, for as long as the span waits for its export. */
function cut(text: string): string {
  return text.length > MAX_ATTRIBUTE_CHARS ? Buffer.from(text.slice(0, MAX_ATTRIBUTE_CHARS)).toString() : text;
}

function cleanAttributes(attributes: Attributes = {}): Record<string, string | number | boolean> {
  const cleaned: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) cleaned[key] = typeof value === "string" ? cut(scrubSecrets(value)) : value;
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

function errorType(error: unknown): string {
  const { name, code } = (error ?? {}) as { name?: string; code?: unknown };
  return typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : (name ?? "Error");
}

function recordError(span: Span, error: unknown): void {
  const type = errorType(error);
  span.setAttribute("error.type", type);
  if (EXPECTED_ERRORS.has(type) || (error instanceof AgentFSError && !FAULT_CODES.has(error.code))) return;
  span.setStatus({ code: api.SpanStatusCode.ERROR });
  if (!(error instanceof Error)) return;
  // The message stays in the server log.
  span.recordException({ name: type, message: "", stack: stackFrames(error) });
}

export async function withSpan<T>(
  name: string,
  fn: (span: OtelSpan) => Promise<T>,
  { kind, attributes, startTime = performance.now(), parent, metric, childOnly }: SpanOptions = {},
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
  const labels: Attributes = { ...attributes };
  const span =
    childOnly && !api.trace.getSpan(context)
      ? undefined
      : tracer.startSpan(
          name,
          {
            kind: kind && api.SpanKind[kind === "server" ? "SERVER" : "CLIENT"],
            attributes: cleanAttributes(attributes),
            startTime,
          },
          context,
        );
  const fail = (error: unknown) => {
    labels["error.type"] = errorType(error);
    if (span) recordError(span, error);
  };
  const outer = context.getValue(handleKey) as OtelSpan | undefined;
  const holds: Promise<unknown>[] = [];
  const handle: OtelSpan = {
    setAttributes(more) {
      Object.assign(labels, more);
      span?.setAttributes(cleanAttributes(more));
    },
    recordError: fail,
    holdOpen(done) {
      holds.push(done);
      outer?.holdOpen(done);
    },
  };
  try {
    return await (span
      ? api.context.with(api.trace.setSpan(context, span).setValue(handleKey, handle), () => fn(handle))
      : fn(handle));
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    const settled = performance.now();
    const finish = (end: number) => {
      // Explicit, because the SDK falls back to whole milliseconds when a start time was given.
      span?.end(end);
      if (metric) recordDuration(metric, settled - startTime, labels);
    };
    if (holds.length === 0) finish(settled);
    else void Promise.all(holds).catch(fail).then(() => finish(performance.now()));
  }
}

export function setActiveSpanAttributes(attributes: Attributes): void {
  api.trace.getActiveSpan()?.setAttributes(cleanAttributes(attributes));
}

function recordDuration(name: DurationMetric, ms: number, attributes: Attributes): void {
  const seconds = name.startsWith("http.");
  let histogram = histograms.get(name);
  if (!histogram) {
    histogram = meter.createHistogram(name, {
      description: DURATIONS[name],
      unit: seconds ? "s" : "ms",
      advice: { explicitBucketBoundaries: seconds ? SECOND_BUCKETS : MS_BUCKETS },
    });
    histograms.set(name, histogram);
  }
  const labels = Object.fromEntries(METRIC_LABELS.filter((k) => attributes[k] !== undefined).map((k) => [k, attributes[k]]));
  histogram.record(seconds ? ms / 1000 : ms, labels);
}

// shortcut: the first FROM, INTO, UPDATE or JOIN target counts as the table, wrong for
// `EXTRACT(x FROM y)`; use a SQL parser when a dashboard shows such a label.
const MAIN_TABLE = /\b(?:from|into|update|join)\s+"?([a-z_]\w*)/i;
/** The texts are literals in the code with a varying number of `?`, so this rarely fills up. */
const MAX_PARSED_SQL = 2_000;
const parsedSql = new Map<string, Attributes>();

function sqlLabels(sql: string): Attributes {
  let labels = parsedSql.get(sql);
  if (!labels) {
    labels = {
      "db.operation": /^\s*([a-z]+)/i.exec(sql)?.[1]?.toUpperCase() ?? "OTHER",
      "db.sql.table": MAIN_TABLE.exec(sql)?.[1]?.toLowerCase(),
    };
    if (parsedSql.size >= MAX_PARSED_SQL) parsedSql.clear();
    parsedSql.set(sql, labels);
  }
  return labels;
}

export function recordSql(engine: "sqlite" | "postgres", sql: string, start: number, error?: unknown): void {
  const end = performance.now();
  const labels = sqlLabels(sql);
  recordDuration("agentfs.db.statement.duration", end - start, error ? { ...labels, "error.type": errorType(error) } : labels);
  // Only inside a request or a job: the background loops would start a trace per statement.
  if (!traceStatements || !api.trace.getActiveSpan()) return;
  const table = labels["db.sql.table"];
  const span = tracer.startSpan(`${labels["db.operation"]}${table ? ` ${table}` : ""}`, {
    kind: api.SpanKind.CLIENT,
    startTime: start,
    attributes: cleanAttributes({ ...labels, "db.system": engine === "postgres" ? "postgresql" : engine, "db.statement": sql.replace(/\s+/g, " ").trim() }),
  });
  if (error) recordError(span, error);
  span.end(end);
}

export function observeGauge(name: string, description: string, read: () => number): void {
  meter.createObservableGauge(name, { description }).addCallback((result) => result.observe(read()));
}

/**
 * How late the event loop runs, as `nodejs.eventloop.delay.*` in seconds since
 * the last export. A request span opens only once the loop is free, so a stall
 * shows here and not in the span of the request that waited for it.
 */
function startEventLoopDelayGauges(): void {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const readings = {
    min: () => delay.min,
    max: () => delay.max,
    mean: () => delay.mean,
    p50: () => delay.percentile(50),
    p90: () => delay.percentile(90),
    p99: () => delay.percentile(99),
  };
  const gauges = Object.entries(readings).map(([stat, read]) => ({
    read,
    gauge: meter.createObservableGauge(`nodejs.eventloop.delay.${stat}`, {
      description: `Event loop delay since the last export: ${stat}`,
      unit: "s",
    }),
  }));
  const collect = (result: BatchObservableResult) => {
    // Before the first sample the values are sentinels.
    if (delay.count === 0) return;
    for (const { gauge, read } of gauges) result.observe(gauge, read() / 1e9);
    delay.reset();
  };
  const observables = gauges.map(({ gauge }) => gauge);
  meter.addBatchObservableCallback(collect, observables);
  stopEventLoopDelay = () => {
    meter.removeBatchObservableCallback(collect, observables);
    delay.disable();
    stopEventLoopDelay = undefined;
  };
}
