import { AsyncLocalStorage } from "node:async_hooks";

// OpenTelemetry facade. It has no OpenTelemetry import, so any module can use it:
// the SDK lives in ./otel-impl and loads only when OTEL_EXPORTER_OTLP_ENDPOINT is
// set, in the CLI only with AGENT_FS_OTEL_CLI too. Without it every function here is
// one variable check. docs/observability.md

export type Attributes = Record<string, string | number | boolean | undefined>;

export interface OtelSpan {
  setAttributes(attributes: Attributes): void;
  /** Mark the span failed. The error's message is never exported: it can quote a file or a path. */
  recordError(error: unknown): void;
  /**
   * Keep this span, and the spans around it, open until `done` settles: the work outlives
   * `fn`, as a streamed body does. A rejection marks them failed. Metrics still record the
   * time until `fn` settled, so a slow reader does not look like a slow server.
   */
  holdOpen(done: Promise<unknown>): void;
}

/** Histograms a span can record its duration in. Units: seconds for `http.*`, milliseconds for the rest. */
export type DurationMetric =
  | "http.server.request.duration"
  | "agentfs.op.duration"
  | "agentfs.storage.call.duration"
  | "agentfs.embedding.call.duration"
  | "agentfs.search.duration"
  | "agentfs.db.statement.duration";

export interface SpanOptions {
  kind?: "server" | "client";
  attributes?: Attributes;
  /** `performance.now()` at the real start, when the span opens later than the work. */
  startTime?: number;
  /** Headers of a trusted caller whose trace to continue, or null for a new trace. Default: the active span. */
  parent?: Headers | null;
  /** Also record the duration here, labelled with the attributes that have few distinct values. */
  metric?: DurationMetric;
  /** Without an active span, record only the metric: a background loop must not start a trace per call. */
  childOnly?: boolean;
}

const NOOP_SPAN: OtelSpan = { setAttributes() {}, recordError() {}, holdOpen() {} };

let impl: typeof import("./otel-impl.js") | undefined;

/** True once the SDK runs, not merely when it is configured. */
export function isOtelEnabled(): boolean {
  return impl !== undefined;
}

/** `1`, `true`, `yes` or `on`. */
export function envFlag(name: string): boolean {
  return /^(1|true|yes|on)$/i.test(process.env[name]?.trim() ?? "");
}

let starting: Promise<void> | undefined;

/** Safe to call from parallel requests: the SDK starts once. */
export function initOtel(role: "api" | "cli"): Promise<void> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_SDK_DISABLED === "true") return Promise.resolve();
  // Loading the SDK takes longer than most commands, and the endpoint is often there for another program.
  if (role === "cli" && !envFlag("AGENT_FS_OTEL_CLI")) return Promise.resolve();
  return (starting ??= start(role));
}

async function start(role: "api" | "cli"): Promise<void> {
  try {
    const loaded = await import("./otel-impl.js");
    await loaded.boot(role);
    impl = loaded;
    // A command that finishes exports its spans here. One that fails calls
    // process.exit(), which skips this event: see flushOtel. Exit explicitly, because
    // the export's own retries would keep the process waiting for a dead collector.
    if (role === "cli") process.once("beforeExit", () => void shutdownOtel().finally(() => process.exit()));
    if (role === "api") console.log(`[OTel] enabled for ${loaded.resolveServiceName(role)}`);
  } catch (err) {
    console.warn("[OTel] disabled after initialization failure:", err);
  }
}

/** Wait for `work`, but at most 1.5 s: a dead collector cannot hold the exit. False when it hit the limit. */
async function bounded(work: Promise<void>): Promise<boolean> {
  let timer: Timer | undefined;
  const limit = new Promise<false>((resolve) => (timer = setTimeout(resolve, 1_500, false)));
  const settled = work.then(() => true, () => true);
  const inTime = await Promise.race([settled, limit]);
  // A pending timer keeps the process alive, which delayed every command by the full limit.
  clearTimeout(timer);
  return inTime;
}

let collectorStalled = false;

/** Export what is pending and turn tracing off. Bounded. */
export async function shutdownOtel(): Promise<void> {
  const running = impl;
  impl = undefined;
  starting = undefined;
  collectorStalled = false;
  if (running) await bounded(running.shutdown());
}

/** Export the finished spans now, for a process that may exit right after. Bounded, and a dead collector costs one wait. */
export async function flushOtel(): Promise<void> {
  if (impl && !collectorStalled) collectorStalled = !(await bounded(impl.flush()));
}

/** Run `fn` in a span. It ends when `fn` settles; a throw marks it failed and passes through. */
export async function withSpan<T>(
  name: string,
  fn: (span: OtelSpan) => Promise<T>,
  options?: SpanOptions,
): Promise<T> {
  return impl ? impl.withSpan(name, fn, options) : fn(NOOP_SPAN);
}

/** Add attributes to the span that is active now, if there is one. */
export function setActiveSpanAttributes(attributes: Attributes): void {
  impl?.setActiveSpanAttributes(attributes);
}

/**
 * `target` with each method in `describe` running in a CLIENT span named
 * `<prefix> <method>`. Returns `target` itself when telemetry is off. Calls
 * `target` makes on itself are not traced twice. A `describe` function gets the
 * span too, for a result that is not complete yet.
 */
export function traceMethods<T extends object>(
  target: T,
  prefix: string,
  metric: DurationMetric,
  describe: Partial<Record<keyof T & string, (args: any[], result: any, span: OtelSpan) => Attributes>>,
  attributes: Attributes,
): T {
  if (!impl) return target;
  return new Proxy(target, {
    // The target as receiver, so getters and private fields keep working.
    get(_, key) {
      const member = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      const info = Object.hasOwn(describe, key) ? describe[key as keyof T & string] : undefined;
      if (!info) return member.bind(target);
      return (...args: any[]) =>
        withSpan(
          `${prefix} ${String(key)}`,
          async (span) => {
            const result = await member.apply(target, args);
            span.setAttributes(info(args, result, span));
            return result;
          },
          { kind: "client", metric, childOnly: true, attributes: { ...attributes, "agentfs.operation": String(key) } },
        );
    },
  });
}

/**
 * Record one SQL statement that ran since `start` (`performance.now()`). Pass the
 * text with its placeholders, never the values.
 */
export function recordSql(engine: "sqlite" | "postgres", sql: string, start: number, error?: unknown): void {
  impl?.recordSql(engine, sql, start, error);
}

/** Report what `read` returns at every metric export. */
export function observeGauge(name: string, description: string, read: () => number): void {
  impl?.observeGauge(name, description, read);
}

// Taken at module load, where no request or span is active.
const runContextFree = AsyncLocalStorage.snapshot();

/**
 * Run `fn` outside the caller's async context. Wrap the call that arms background
 * work from a request, so its spans open their own trace instead of joining that request's.
 */
export function runDetached<T>(fn: () => T): T {
  return runContextFree(fn);
}

const TRACEPARENT = /^(?!ff)[0-9a-f]{2}-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;
const TRACESTATE = /^[\x20-\x7e]{1,512}$/;

/**
 * W3C trace headers for the active span, or else for the caller in the TRACEPARENT
 * and TRACESTATE environment variables. That part works with telemetry off.
 */
export function traceHeaders(): Record<string, string> {
  const active = impl?.activeTraceHeaders();
  if (active?.traceparent) return active;
  const traceparent = process.env.TRACEPARENT?.trim();
  if (!traceparent || !TRACEPARENT.test(traceparent)) return {};
  const tracestate = process.env.TRACESTATE?.trim();
  return { traceparent, ...(tracestate && TRACESTATE.test(tracestate) && { tracestate }) };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * `fetch` for the agent-fs API only (never storage, webhooks or embedding providers):
 * it adds the caller's trace headers, with telemetry off too, so the server can join
 * the trace. A redirect can lead to another origin, so it is not followed with them:
 * the request goes out again without them, and `fetch` follows from there.
 */
export async function fetchWithTrace(url: string | URL, init: BunFetchRequestInit = {}): Promise<Response> {
  const trace = Object.entries(traceHeaders());
  if (trace.length === 0) return fetch(url, init);
  const headers = new Headers(init.headers);
  for (const [name, value] of trace) headers.set(name, value);
  const res = await fetch(url, { ...init, headers, redirect: "manual" });
  if (init.redirect === "manual" || !REDIRECTS.has(res.status)) return res;
  await res.body?.cancel();
  return fetch(url, init);
}
