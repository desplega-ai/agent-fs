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

const TRANSPORT_HEADERS = new Set(["host", "content-length", "transfer-encoding"]);

export function validateApiHeaders(value: unknown, source: string): Headers {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiHeadersError(`${source} must be a JSON object of header names to string values`);
  }

  const headers = new Headers();
  for (const [name, field] of Object.entries(value)) {
    if (typeof field !== "string") {
      throw new ApiHeadersError(`${source} must contain only string values`);
    }
    if (TRANSPORT_HEADERS.has(name.toLowerCase())) {
      throw new ApiHeadersError(`${source} cannot set Host, Content-Length or Transfer-Encoding`);
    }
    // Validate before Headers can normalize an invalid field or expose it in an error.
    if (!name || /[^!#$%&'*+.^_`|~0-9A-Za-z-]/.test(name) || /[^\t\x20-\x7e\x80-\xff]/.test(field)) {
      throw new ApiHeadersError(`${source} contains an invalid HTTP header name or value`);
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
