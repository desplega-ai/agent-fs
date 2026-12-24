import { extractHtmlText } from "../search/html.js";
import { extractPdfText } from "../search/pdf.js";

const MIME_MAP: Record<string, string> = {
  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  ico: "image/x-icon",
  avif: "image/avif",
  bmp: "image/bmp",
  // Audio
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  // Video
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  // Documents
  pdf: "application/pdf",
  // Text/code
  txt: "text/plain",
  md: "text/markdown",
  mdx: "text/markdown",
  html: "text/html",
  css: "text/css",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  xml: "application/xml",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  yaml: "application/x-yaml",
  yml: "application/x-yaml",
  toml: "application/toml",
  // Code (all text/plain — correct for S3 delivery)
  ts: "text/plain",
  tsx: "text/plain",
  js: "text/javascript",
  jsx: "text/javascript",
  py: "text/x-python",
  rb: "text/x-ruby",
  rs: "text/x-rust",
  go: "text/x-go",
  java: "text/x-java",
  c: "text/x-c",
  cpp: "text/x-c++",
  h: "text/x-c",
  hpp: "text/x-c++",
  sh: "text/x-shellscript",
  sql: "text/x-sql",
  graphql: "text/x-graphql",
  // Data files
  parquet: "application/vnd.apache.parquet",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  db: "application/vnd.sqlite3",
  sqlite: "application/vnd.sqlite3",
  sqlite3: "application/vnd.sqlite3",
  // Archives
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
};

export function detectMimeType(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return MIME_MAP[ext] ?? "application/octet-stream";
}

// Markup a browser renders as a document that can run script.
const ACTIVE_DOCUMENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/xml",
  "text/xml",
]);

/**
 * The type an object copied (mv/cp) to `to` is stored with. It keeps the
 * source type, so a moved PDF is still indexed as a PDF, except a markup type
 * that `to`'s extension does not imply: that one takes the destination type.
 */
export function copiedMimeType(sourceType: string | undefined, to: string): string {
  const target = detectMimeType(to);
  if (!sourceType) return target;
  const base = sourceType.split(";")[0]?.trim().toLowerCase() ?? "";
  return ACTIVE_DOCUMENT_TYPES.has(base) && base !== target ? target : sourceType;
}

/**
 * Add `charset=utf-8` to a text-family content type for HTTP delivery.
 *
 * `detectMimeType` stays a bare type because it is also stored as object and DB
 * metadata. Only the HTTP boundaries need the charset: a text response with no
 * charset lets the client fall back to its locale default (cp1252 on Windows),
 * which mojibakes every multibyte character.
 */
export function withUtf8Charset(contentType: string): string {
  const base = contentType.split(";")[0]?.trim() ?? "";
  if (!isIndexableMimeType(base)) return contentType;
  if (/;\s*charset=/i.test(contentType)) return contentType;
  return `${contentType}; charset=utf-8`;
}

/** Encode a filename parameter for RFC 5987 Content-Disposition headers. */
export function encodeRFC5987ValueChars(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function isIndexableMimeType(contentType: string): boolean {
  const normalized = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    normalized.startsWith("text/") ||
    normalized === "application/json" ||
    normalized === "application/x-ndjson" ||
    normalized === "application/xml" ||
    normalized === "application/x-yaml" ||
    normalized === "application/toml" ||
    normalized === "image/svg+xml"
  );
}

export function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function decodeIndexableText(
  bytes: Uint8Array,
  contentType: string
): string | null {
  const decoded = decodeUtf8Strict(bytes);
  if (decoded === null) return null;

  if (isIndexableMimeType(contentType)) return decoded;

  // Unknown extension/content-type: index it only when it is plainly text.
  if (contentType === "application/octet-stream" && looksLikeTextBytes(bytes)) {
    return decoded;
  }

  return null;
}

/**
 * `decodeIndexableText` piece by piece, so a large file is never held in memory.
 * Yields null as soon as the bytes turn out not to be text.
 */
export async function* indexableTextPieces(
  body: Uint8Array | ReadableStream<Uint8Array>,
  contentType: string
): AsyncGenerator<string | null> {
  const unknownType = contentType === "application/octet-stream";
  const mayBeText = unknownType || isIndexableMimeType(contentType);
  let size = 0;
  let controls = 0;
  const inspect = (bytes: Uint8Array) => {
    size += bytes.length;
    if (unknownType) controls += controlBytes(bytes);
    return mayBeText && controls !== Infinity;
  };
  yield* textPieces(body, { fatal: true, inspect });
  if (!mayBeText || !mostlyText(controls, size)) yield null;
}

/**
 * The UTF-8 text of `body` as it arrives. Yields null, and stops reading, when
 * `inspect` refuses a chunk, or `fatal` is set and the bytes are not UTF-8.
 */
export async function* textPieces(
  body: Uint8Array | ReadableStream<Uint8Array>,
  { fatal = false, inspect = () => true }: { fatal?: boolean; inspect?: (bytes: Uint8Array) => boolean } = {}
): AsyncGenerator<string | null> {
  const decoder = new TextDecoder("utf-8", { fatal });
  const decode = (bytes?: Uint8Array) => {
    try {
      return decoder.decode(bytes, { stream: bytes !== undefined });
    } catch {
      return null;
    }
  };
  for await (const bytes of (body instanceof Uint8Array ? [body] : body) as AsyncIterable<Uint8Array>) {
    const text = inspect(bytes) ? decode(bytes) : null;
    yield text;
    if (text === null) return;
  }
  yield decode();
}

/** How many control bytes text has no use for; Infinity with a NUL byte, which is never text. */
function controlBytes(bytes: Uint8Array): number {
  let controls = 0;
  // An index loop: the byte iterator costs over 10 times more on a large file.
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte >= 32) continue;
    if (byte === 0) return Infinity;
    if (byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13) controls++;
  }
  return controls;
}

const mostlyText = (controls: number, size: number) => size === 0 || controls / size < 0.01;

function looksLikeTextBytes(bytes: Uint8Array): boolean {
  return mostlyText(controlBytes(bytes), bytes.length);
}

export function isHtmlMimeType(contentType: string): boolean {
  return contentType.split(";")[0]?.trim().toLowerCase() === "text/html";
}

/**
 * What search indexes for a text file with this content: the content itself,
 * or for an HTML page its text without markup. `null` when the page opts out
 * with `<meta name="robots" content="noindex">`.
 */
export async function indexableTextOf(content: string, contentType: string): Promise<string | null> {
  if (!isHtmlMimeType(contentType)) return content;
  const html = await extractHtmlText(content);
  return html.noindex ? null : html.text;
}

/**
 * What search indexes for an HTML page, `undefined` for any other type. Other
 * requests run while a long page is read. Read it before its version is recorded,
 * so that they never see the new version with the old text in search.
 */
export async function htmlPageText(content: string | Uint8Array, contentType: string): Promise<IndexableText | null | undefined> {
  if (!isHtmlMimeType(contentType)) return undefined;
  if (typeof content !== "string") return extractIndexableText(content, contentType);
  const text = await indexableTextOf(content, contentType);
  return text === null ? null : { text };
}

export interface IndexableText {
  text: string;
  pageStarts?: number[];
}

export async function extractIndexableText(
  bytes: Uint8Array,
  contentType: string
): Promise<IndexableText | null> {
  if (contentType.split(";")[0]?.trim().toLowerCase() === "application/pdf") {
    return extractPdfText(bytes);
  }
  const decoded = decodeIndexableText(bytes, contentType);
  const text = decoded === null ? null : await indexableTextOf(decoded, contentType);
  return text === null ? null : { text };
}
