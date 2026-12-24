import { AsyncLocalStorage } from "node:async_hooks";

// OpenTelemetry facade. It has no OpenTelemetry import, so any module can use it:
// the SDK lives in ./otel-impl and loads only when OTEL_EXPORTER_OTLP_ENDPOINT is
// set. Without it every function here is one variable check. docs/observability.md

export type Attributes = Record<string, string | number | boolean | undefined>;

export interface OtelSpan {
  setAttributes(attributes: Attributes): void;
  /** Mark the span failed. The error's message is never exported: it can quote a file or a path. */
  recordError(error: unknown): void;
}

export interface SpanOptions {
  kind?: "server" | "client";
  attributes?: Attributes;
  /** `performance.now()` at the real start, when the span opens later than the work. */
  startTime?: number;
  /** Headers of a trusted caller whose trace to continue, or null for a new trace. Default: the active span. */
  parent?: Headers | null;
}

const NOOP_SPAN: OtelSpan = { setAttributes() {}, recordError() {} };

let impl: typeof import("./otel-impl.js") | undefined;

/** True once the SDK runs, not merely when it is configured. */
export function isOtelEnabled(): boolean {
  return impl !== undefined;
}

export async function initOtel(role: "api" | "cli"): Promise<void> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_SDK_DISABLED === "true" || impl) return;
  try {
    const loaded = await import("./otel-impl.js");
    await loaded.boot(role);
    impl = loaded;
    if (role === "api") console.log(`[OTel] enabled for ${loaded.resolveServiceName(role)}`);
  } catch (err) {
    console.warn("[OTel] disabled after initialization failure:", err);
  }
}

/** Export what is pending and turn tracing off. Bounded: a dead collector cannot hold the exit. */
export async function shutdownOtel(): Promise<void> {
  const running = impl;
  impl = undefined;
  if (running) await Promise.race([running.shutdown().catch(() => {}), Bun.sleep(1_500)]);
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

/** W3C trace headers from the TRACEPARENT and TRACESTATE environment variables. */
function traceHeaders(): Record<string, string> {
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
