import { getConfig } from "@/core/config.js";
import { parseSource, SOURCE_HEADER } from "@/core/webhooks/source.js";
import { listFolderSuggestion, normalizePath } from "@/core/ops/paths.js";
import { fetchWithTrace, flushOtel, initOtel, isOtelEnabled, traceHeaders, withSpan } from "@/core/otel.js";
import { ApiHeadersError, resolveApiHeaders } from "./lib/api-headers.js";

const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 2;
const READ_ONLY_OPS = new Set([
  "cat", "ls", "stat", "reveal", "tail", "log", "diff", "recent",
  "grep", "fts", "search", "vec-search", "tree", "glob", "find", "sql",
  "signed-url", "comment-list", "comment-get", "comment-notification-list",
  "drive-members",
]);

const API_ERROR_CODES = new Set([
  "BAD_REQUEST", "CONFLICT", "EDIT_CONFLICT", "EMBEDDING_PROVIDER_ERROR",
  "FORBIDDEN", "INDEXING_IN_PROGRESS", "INTERNAL_ERROR", "NOT_FOUND",
  "PERMISSION_DENIED", "QUOTA_EXCEEDED", "RATE_LIMITED", "REGISTRATION_DOMAIN_NOT_ALLOWED",
  "STORAGE_UNAVAILABLE", "UNAUTHORIZED", "UNSUPPORTED_OPERATION", "VALIDATION_ERROR",
  "VERSIONING_REQUIRED",
]);

let commandName = "request";

/** Names this process's request spans, for example `cli write`. */
export function setCommandName(name: string): void {
  commandName = name;
}

type ErrorContext = { path?: unknown; from?: unknown; driveId?: unknown };

async function safeApiError(res: Response, context?: ErrorContext): Promise<ApiHeadersError> {
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    return new ApiHeadersError(
      `The API or proxy returned a redirect (HTTP ${res.status}). Check the API URL and proxy credentials.`,
      res.status,
    );
  }
  const fallback = `Agent FS API request failed (HTTP ${res.status})`;
  if (res.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    await res.body?.cancel().catch(() => {});
    return new ApiHeadersError(fallback, res.status);
  }
  const body = await res.json().catch(() => null);
  if (typeof body?.error !== "string" || !API_ERROR_CODES.has(body.error) || typeof body.message !== "string") {
    return new ApiHeadersError(fallback, res.status);
  }

  const code: string = body.error;
  let message = `${fallback}: ${code}`;
  // Use only fixed text, caller-supplied paths and numeric versions. A proxy can return JSON too.
  if (code === "NOT_FOUND" && res.status === 404) {
    const path = context?.path ?? context?.from;
    if (typeof path === "string") {
      const file = normalizePath(path);
      for (const prefix of ["File not found", "File or folder not found"]) {
        if (body.message === `${prefix}: ${file}`) return new ApiHeadersError(`${prefix}: ${file}`, res.status, code);
      }
    }
    const drive = context?.driveId;
    if (typeof drive === "string") {
      for (const prefix of ["Drive not found", "Drive not found in org"]) {
        if (body.message === `${prefix}: ${drive}`) return new ApiHeadersError(`${prefix}: ${drive}`, res.status, code);
      }
    }
  }
  if (code === "VALIDATION_ERROR" && res.status === 400) {
    // cat and tail on a folder. The hint is rebuilt here from the caller's path.
    const path = context?.path;
    if (typeof path === "string") {
      const dir = normalizePath(path);
      if (body.message === `Path is a directory: ${dir}`) {
        return new ApiHeadersError(
          `Path is a directory: ${dir}\n  Suggestion: ${listFolderSuggestion(dir)}`,
          res.status,
          code,
        );
      }
    }
  }
  if (code === "EDIT_CONFLICT" && res.status === 409) {
    const versions = /^Expected version (-?\d{1,16}) but file is at version (\d{1,16})$/.exec(body.message);
    if (versions) {
      message = `Expected version ${versions[1]} but file is at version ${versions[2]}`;
      message += "\n  Suggestion: Re-read the file to get the current version and retry";
    }
  }
  return new ApiHeadersError(message, res.status, code);
}

export class ApiClient {
  private baseUrl: string;
  private apiKey: string;
  private timeoutMs: number;
  private readonly configuredHeaders: unknown;
  private extraHeaders?: Headers | null;
  private me?: Promise<any>;

  constructor() {
    const config = getConfig();
    this.baseUrl =
      process.env.AGENT_FS_API_URL ??
      config.apiUrl ??
      `http://${config.server.host}:${config.server.port}`;
    this.apiKey =
      process.env.AGENT_FS_API_KEY ??
      config.apiKey ??
      config.auth.apiKey;
    this.configuredHeaders = config.apiHeaders;
    this.timeoutMs = getTimeoutMs(process.env.AGENT_FS_HTTP_TIMEOUT_MS);
  }

  private getExtraHeaders(): Headers | null {
    // Read on the first request so config commands can repair an invalid setting.
    if (this.extraHeaders === undefined) {
      this.extraHeaders = resolveApiHeaders(this.configuredHeaders);
    }
    return this.extraHeaders;
  }

  private async fetchApi(path: string, opts: BunFetchRequestInit, context?: ErrorContext): Promise<Response> {
    await initOtel("cli");
    let failed = true;
    try {
      const res = await withSpan(
        `cli ${commandName}`,
        async (span) => {
          const res = await this.sendApi(path, opts, context);
          span.setAttributes({ "http.response.status_code": res.status });
          return res;
        },
        {
          kind: "client",
          parent: new Headers(traceHeaders()),
          attributes: { "http.request.method": opts.method ?? "GET", "server.address": URL.parse(this.baseUrl)?.hostname },
        },
      );
      failed = !res.ok;
      if (res.ok || !isOtelEnabled()) return res;
      // Read the body before the flush: the request's timeout could cut it off meanwhile.
      const body = await res.arrayBuffer();
      return new Response(body.byteLength ? body : null, res);
    } finally {
      // Commands call process.exit() on an error, which would drop the span. A mount runs on.
      if (failed && commandName !== "mount") await flushOtel();
    }
  }

  private async sendApi(path: string, opts: BunFetchRequestInit, context?: ErrorContext): Promise<Response> {
    const extra = this.getExtraHeaders();
    const url = `${this.baseUrl}${path}`;
    const source = parseSource(process.env.AGENT_FS_SOURCE);
    if (source) {
      const headers = new Headers(opts.headers);
      headers.set(SOURCE_HEADER, source);
      opts = { ...opts, headers };
    }
    if (extra) {
      if (new URL(url).origin !== new URL(this.baseUrl).origin) {
        throw new ApiHeadersError("Extra headers can only be sent to the configured API origin");
      }
      const headers = new Headers(extra);
      new Headers(opts.headers).forEach((value, name) => headers.set(name, value));
      // A redirect could forward custom credentials. Turn off Bun's wire log too.
      opts = { ...opts, headers, redirect: "manual", verbose: false };
    }
    const res = await fetchWithTrace(url, opts);
    if (extra && !res.ok) {
      throw await safeApiError(res, context);
    }
    return res;
  }

  private async request(
    path: string,
    opts?: RequestInit,
    retryTimeout = (opts?.method ?? "GET").toUpperCase() === "GET",
    timeoutMs = this.timeoutMs,
    context?: ErrorContext
  ): Promise<any> {
    const headers = new Headers(opts?.headers);
    if (this.apiKey) {
      headers.set("Authorization", `Bearer ${this.apiKey}`);
    }
    headers.set("Content-Type", "application/json");

    const res = await this.fetchWithTimeout(path, { ...opts, headers }, retryTimeout, timeoutMs, context);

    let body: any;
    try {
      body = await res.json();
    } catch {
      const text = this.getExtraHeaders() ? "" : await res.text().catch(() => "");
      throw new Error(`Unexpected response from daemon (${res.status}): ${text || "empty"}`);
    }
    if (!res.ok) {
      const msg = body.message ?? body.error ?? "Request failed";
      const suggestion = body.suggestion ? `\n  Suggestion: ${body.suggestion}` : "";
      throw Object.assign(new Error(`${msg}${suggestion}`), { code: body.error, status: res.status });
    }
    return body;
  }

  async get(path: string): Promise<any> {
    return this.request(path);
  }

  async post(path: string, body: any): Promise<any> {
    return this.request(path, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async patch(path: string, body: any): Promise<any> {
    return this.request(path, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  async del(path: string): Promise<any> {
    return this.request(path, { method: "DELETE" });
  }

  async callOp(orgId: string, op: string, params: Record<string, any>, opts: { timeoutMs?: number } = {}): Promise<any> {
    return this.request(
      `/orgs/${orgId}/ops`,
      { method: "POST", body: JSON.stringify({ op, ...params }) },
      READ_ONLY_OPS.has(op),
      opts.timeoutMs,
      params
    );
  }

  /** Asked once per process and key: the org lookup, the drive lookup and the command can each need it. */
  getMe(): Promise<{ userId: string; email: string; defaultOrgId: string | null; defaultDriveId: string | null }> {
    return (this.me ??= this.get("/auth/me"));
  }

  async getEvents(orgId: string, driveId: string, signal: AbortSignal): Promise<Response> {
    const headers = new Headers({ Accept: "text/event-stream" });
    if (this.apiKey) headers.set("Authorization", `Bearer ${this.apiKey}`);
    let res: Response;
    try {
      res = await this.fetchApi(`/orgs/${orgId}/drives/${driveId}/events`, { headers, signal });
    } catch (err) {
      if (err instanceof ApiHeadersError) throw err;
      throw new Error(
        `Cannot connect to agent-fs daemon at ${this.baseUrl}. Is it running? Start with: agent-fs daemon start`
      );
    }
    if (!res.ok) {
      let body: any;
      const text = await res.text().catch(() => "");
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(
          `Unexpected response from daemon (${res.status}): ${text || "empty"}`
        );
      }
      const message = body.message ?? body.error ?? `Request failed (${res.status})`;
      const suggestion = body.suggestion ? `\n  Suggestion: ${body.suggestion}` : "";
      throw new Error(`${message}${suggestion}`);
    }
    return res;
  }

  setApiKey(key: string): void {
    this.apiKey = key;
    this.me = undefined;
  }

  /**
   * Binary upload to `PUT /orgs/:orgId/drives/:driveId/files/<path>/raw`.
   *
   * Bypasses the JSON op path so the body can exceed the 10 MB JSON cap (up
   * to the configured HTTP body limit). Used by the FUSE helper's close-time PUT
   * (mediated by the daemon's IPC handler in-process) and by tests.
   */
  async putRaw(
    orgId: string,
    driveId: string,
    path: string,
    bytes: Uint8Array,
    opts: { ifMatch?: number; contentHash?: string; message?: string } = {}
  ): Promise<{
    version: number;
    path: string;
    deduped: boolean;
    contentHash: string | null;
    size: number;
    warnings?: Array<{ link: string; resolvedPath: string; message: string }>;
  }> {
    const headers = new Headers();
    headers.set("Content-Type", "application/octet-stream");
    if (this.apiKey) {
      headers.set("Authorization", `Bearer ${this.apiKey}`);
    }
    if (opts.ifMatch !== undefined) {
      headers.set("If-Match", String(opts.ifMatch));
    }
    if (opts.contentHash) {
      headers.set("X-Agent-FS-Content-Hash", opts.contentHash);
    }
    if (opts.message) {
      // Header values must be Latin-1; fetch's Headers throws on a raw
      // non-ASCII message (e.g. an em dash). Percent-encode for transport
      // and flag it so the server knows to decode it back on read (an
      // unflagged header is trusted as a literal, e.g. "50% done").
      headers.set("X-Agent-FS-Message", encodeURIComponent(opts.message));
      headers.set("X-Agent-FS-Message-Encoding", "percent");
    }
    const encoded = encodeRawPath(path);
    const endpoint = `/orgs/${orgId}/drives/${driveId}/files/${encoded}/raw`;

    // Cast the Uint8Array body via BufferSource. fetch's lib.dom type is
    // tighter than the runtime accepts. Bun handles it directly.
    const res = await this.fetchWithTimeout(
      endpoint,
      { method: "PUT", headers, body: bytes as BodyInit },
      false,
      undefined,
      { path: decodeURIComponent(encoded), driveId }
    );

    let body: any;
    const text = await res.text();
    try {
      body = JSON.parse(text);
    } catch {
      // Bun answers an over-limit Content-Length with a bare 413 before the app sees it.
      const detail = this.getExtraHeaders() ? "" : text;
      throw Object.assign(new Error(
        `Unexpected response from daemon (${res.status}): ${detail || "empty"}`
      ), { status: res.status });
    }
    if (!res.ok) {
      const msg = body.message ?? body.error ?? "Request failed";
      const suggestion = body.suggestion ? `\n  Suggestion: ${body.suggestion}` : "";
      throw Object.assign(new Error(`${msg}${suggestion}`), { code: body.error, status: res.status });
    }
    return {
      version: body.version,
      path: body.path ?? path,
      deduped: Boolean(body.deduped),
      contentHash: res.headers.get("X-Agent-FS-Content-Hash") ?? body.contentHash ?? null,
      size: body.size ?? bytes.length,
      ...(Array.isArray(body.warnings) && body.warnings.length > 0 && { warnings: body.warnings }),
    };
  }

  async getRaw(
    orgId: string,
    driveId: string,
    path: string
  ): Promise<{
    bytes: Uint8Array;
    contentType: string | null;
    version: number | null;
    contentHash: string | null;
  }> {
    const headers = new Headers();
    if (this.apiKey) {
      headers.set("Authorization", `Bearer ${this.apiKey}`);
    }
    const encoded = encodeRawPath(path);
    const endpoint = `/orgs/${orgId}/drives/${driveId}/files/${encoded}/raw`;

    const res = await this.fetchWithTimeout(endpoint, { method: "GET", headers }, true, undefined, { path: decodeURIComponent(encoded), driveId });

    if (!res.ok) {
      let body: any;
      const text = await res.text().catch(() => "");
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(
          `Unexpected response from daemon (${res.status}): ${text || "empty"}`
        );
      }
      const msg = body.message ?? body.error ?? "Request failed";
      const suggestion = body.suggestion ? `\n  Suggestion: ${body.suggestion}` : "";
      throw Object.assign(new Error(`${msg}${suggestion}`), { code: body.error, status: res.status });
    }

    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get("Content-Type"),
      version: parseOptionalInt(res.headers.get("X-Agent-FS-Version")),
      contentHash: res.headers.get("X-Agent-FS-Content-Hash"),
    };
  }

  private async fetchWithTimeout(
    path: string,
    opts: RequestInit,
    retryTimeout: boolean,
    timeoutMs = this.timeoutMs,
    context?: ErrorContext
  ): Promise<Response> {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await this.fetchApi(path, {
          ...opts,
          signal: AbortSignal.timeout(timeoutMs),
        }, context);
      } catch (err) {
        if (err instanceof ApiHeadersError) throw err;
        const timedOut = (err as { name?: string }).name === "TimeoutError";
        if ((timedOut && !retryTimeout) || attempt === MAX_RETRIES) {
          if (timedOut) {
            throw new Error(`agent-fs did not answer within ${formatSeconds(timeoutMs)} s`);
          }
          throw new Error(
            `Cannot connect to agent-fs daemon at ${this.baseUrl}. Is it running? Start with: agent-fs daemon start`
          );
        }
        await Bun.sleep(100 * 2 ** attempt);
      }
    }
    throw new Error("Unreachable");
  }
}

/**
 * The raw route matches everything between `/files/` and `/raw` and
 * decodeURIComponent()s it. Encode per segment: encodeURI would leave `#`
 * and `?` raw, cutting the URL short. Leading slashes are dropped because
 * the route supplies one.
 */
export function encodeRawPath(path: string): string {
  return path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
}

function getTimeoutMs(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_HTTP_TIMEOUT_MS;
}

function formatSeconds(milliseconds: number): string {
  return String(milliseconds / 1_000);
}

function parseOptionalInt(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}
