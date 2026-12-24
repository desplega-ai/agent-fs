import { getConfig, isLocalStorageConfig } from "./config.js";

// Last line of defence for text that leaves the process through telemetry. The
// callers already leave secrets out; this catches one inside a longer string.

const SECRET_ENV_NAME = /(?:^|_)(?:API_?KEY|TOKEN|SECRETS?(?:_KEY)?|PASSWORD|ACCESS_KEY(?:_ID)?|PRIVATE_KEY|ENCRYPTION_KEY|CREDENTIALS)$/;
/** Shorter values would redact ordinary words. */
const MIN_SECRET_LENGTH = 12;

const SECRET_SHAPES: Array<[name: string, shape: RegExp, replacement?: string]> = [
  ["agent_fs_key", /\baf_[0-9a-f]{32,}/g],
  ["webhook_secret", /\bwhsec_[A-Za-z0-9+/=_-]+/g],
  ["bearer", /\bBearer\s+[^\s"',]+/gi],
  ["sk_key", /\bsk-[A-Za-z0-9_-]{16,}/g],
  ["aws_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["google_key", /\bAIza[\w-]{30,}/g],
  ["presigned", /\b(X-Amz-(?:Signature|Credential|Security-Token))=[^&\s"']+/gi, "$1="],
  ["url_password", /(:\/\/[^/\s:@]*):[^/\s@]+@/g, "$1:"],
  ["share_token", /\/(share|site|invites)(?:\/|%2f)+[\w-]{20,}/gi, "/$1/"],
];

let known: Array<[name: string, value: string]> = [];

/** Read the secret values to look for, from the environment and the config. Call it once, before scrubSecrets. */
export function loadSecrets(): void {
  const found = Object.entries(process.env).filter(([name]) => SECRET_ENV_NAME.test(name)) as Array<[string, string]>;
  for (const pair of (process.env.OTEL_EXPORTER_OTLP_HEADERS ?? "").split(",")) {
    found.push(["OTEL_EXPORTER_OTLP_HEADERS", pair.slice(pair.indexOf("=") + 1).trim()]);
  }
  const config = getConfig();
  found.push(["embedding.apiKey", config.embedding.apiKey], ["apiKey", config.apiKey ?? ""], ["auth.apiKey", config.auth?.apiKey ?? ""]);
  if (!isLocalStorageConfig(config.s3)) found.push(["s3.secretAccessKey", config.s3.secretAccessKey]);
  known = found
    .filter(([, value]) => value && value.length >= MIN_SECRET_LENGTH)
    // Longest first, so a secret that contains another one goes as a whole.
    .sort(([, a], [, b]) => b.length - a.length);
}

/** Replace known secret values and token shapes with `[REDACTED:<name>]`. */
export function scrubSecrets(text: string): string {
  for (const [name, value] of known) text = text.replaceAll(value, () => `[REDACTED:${name}]`);
  for (const [name, shape, prefix = ""] of SECRET_SHAPES) text = text.replace(shape, `${prefix}[REDACTED:${name}]`);
  return text;
}
