import { parseSource, SOURCE_HEADER } from "./webhooks/source.js";

export const API_HEADERS_ENV = "AGENT_FS_API_HEADERS";
export const API_HEADERS_CONFIG = "apiHeaders";

export class ApiHeadersError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
  }
}

export function parseApiHeaders(raw: string, source: string): Headers {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ApiHeadersError(`${source} must be valid JSON`);
  }
  return validateApiHeaders(value, source);
}

// The client sets the transport, auth, content, and If-Match headers itself.
// Range and the other conditional headers change what the server returns or writes.
const RESERVED_HEADERS = new Set([
  "host", "content-length", "transfer-encoding",
  "authorization", "content-type", "accept", "if-match",
  "range", "if-range", "if-none-match", "if-modified-since", "if-unmodified-since",
]);

export function validateApiHeaders(value: unknown, source: string): Headers {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiHeadersError(`${source} must be a JSON object of header names to string values`);
  }

  const headers = new Headers();
  for (const [name, field] of Object.entries(value)) {
    if (typeof field !== "string") {
      throw new ApiHeadersError(`${source} must contain only string values`);
    }
    // Validate before Headers can normalize an invalid field or expose it in an error.
    if (!name || /[^!#$%&'*+.^_`|~0-9A-Za-z-]/.test(name) || /[^\t\x20-\x7e\x80-\xff]/.test(field)) {
      throw new ApiHeadersError(`${source} contains an invalid HTTP header name or value`);
    }
    const lowerName = name.toLowerCase();
    if (RESERVED_HEADERS.has(lowerName) || lowerName.startsWith("x-agent-fs-")) {
      throw new ApiHeadersError(`${source} cannot set the reserved header "${name}"`);
    }
    if (headers.has(name)) {
      throw new ApiHeadersError(`${source} contains duplicate header names`);
    }
    headers.set(name, field);
  }
  return headers;
}

export function resolveApiHeaders(configured: unknown): Headers | null {
  const raw = process.env[API_HEADERS_ENV]?.trim();
  const headers = raw
    ? parseApiHeaders(raw, API_HEADERS_ENV)
    : configured !== undefined
      ? validateApiHeaders(configured, API_HEADERS_CONFIG)
      : null;
  return headers?.keys().next().done === false ? headers : null;
}

/** The request with `AGENT_FS_SOURCE` and the extra headers. The request's own headers win. */
export function addClientHeaders(opts: BunFetchRequestInit, extra: Headers | null): BunFetchRequestInit {
  const headers = new Headers(extra ?? undefined);
  new Headers(opts.headers).forEach((value, name) => headers.set(name, value));
  const source = parseSource(process.env.AGENT_FS_SOURCE);
  if (source) headers.set(SOURCE_HEADER, source);
  // A redirect could forward custom credentials. Turn off Bun's wire log too.
  return { ...opts, headers, ...(extra && { redirect: "manual", verbose: false }) };
}
