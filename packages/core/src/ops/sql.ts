import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type {
  DuckDBConnection,
  DuckDBEnumLogicalType,
  DuckDBListVector,
  DuckDBLogicalType,
  DuckDBMapLogicalType,
  DuckDBResult,
  DuckDBStructLogicalType,
  DuckDBStructVector,
  DuckDBUnionLogicalType,
  DuckDBVector,
} from "@duckdb/node-api";
import { eq, and } from "drizzle-orm";
import { schema } from "../db/index.js";
import type {
  OpContext,
  SqlParams,
  SqlResult,
  SqlColumn,
  SqlBoundFile,
  SqlFormat,
} from "./types.js";
import { getS3Key } from "./versioning.js";
import { assertPathInsideDrive, normalizePath } from "./paths.js";
import { glob } from "./glob.js";
import { NotFoundError, ValidationError } from "../errors.js";

const DEFAULT_MAX_ROWS = 1000;

/** Path lookups per turn of the event loop. */
const LOOKUPS_PER_TURN = 100;
/** Bytes of result converted per turn of the event loop, about 2 ms of numbers. */
const RESULT_BYTES_PER_TURN = 64 * 1024;

/** Limit for the column names and types of a result, which AGENT_FS_SQL_MAX_RESULT_BYTES does not count. */
const MAX_COLUMN_BYTES = 1024 * 1024;

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const EXT_FORMATS: Record<string, SqlFormat> = {
  csv: "csv",
  tsv: "tsv",
  tab: "tsv",
  parquet: "parquet",
  xlsx: "xlsx",
  json: "json",
  jsonl: "ndjson",
  ndjson: "ndjson",
  db: "sqlite",
  sqlite: "sqlite",
  sqlite3: "sqlite",
  duckdb: "duckdb",
};

/** Formats DuckDB reads as plain files (referenceable as path literals in FROM). */
const FILE_FORMATS = new Set<SqlFormat>(["csv", "tsv", "parquet", "xlsx", "json", "ndjson"]);
/** Text formats DuckDB transparently decompresses when the file ends in .gz. */
const GZIPPABLE = new Set<SqlFormat>(["csv", "tsv", "json", "ndjson"]);

const LOCAL_EXT: Record<SqlFormat, string> = {
  csv: ".csv",
  tsv: ".tsv",
  parquet: ".parquet",
  xlsx: ".xlsx",
  json: ".json",
  ndjson: ".ndjson",
  sqlite: ".db",
  duckdb: ".duckdb",
};

export function detectSqlFormat(
  path: string
): { format: SqlFormat; gzip: boolean } | null {
  const name = path.toLowerCase().split("/").pop() ?? "";
  const parts = name.split(".");
  if (parts.length < 2) return null;
  let gzip = false;
  let ext = parts.pop()!;
  if (ext === "gz" && parts.length >= 2) {
    gzip = true;
    ext = parts.pop()!;
  }
  const format = EXT_FORMATS[ext];
  if (!format) return null;
  if (gzip && !GZIPPABLE.has(format)) return null;
  return { format, gzip };
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function memoryLimit(): string {
  const raw = process.env.AGENT_FS_SQL_MEMORY_LIMIT?.trim();
  if (raw && /^[0-9]+(\.[0-9]+)?\s*(B|KB|MB|GB|TB|KiB|MiB|GiB)?$/i.test(raw)) {
    return raw;
  }
  return "512MB";
}

/** Applies the memory limit to a DuckDB instance. Every instance that reads documents needs it. */
async function limitMemory(conn: { run: (sql: string) => Promise<unknown> }): Promise<void> {
  await conn.run(`SET memory_limit=${lit(memoryLimit())}`);
  // No spill files: closing an instance that has some throws after the lockdown and aborts the process.
  await conn.run("SET temp_directory=''");
}

/** SQL single-quoted string literal (paths we generate never contain quotes, but escape anyway). */
function lit(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** SQL double-quoted identifier. */
function qid(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * A DuckDB reader call. `source` is SQL: one string literal, or a list literal
 * for the readers that take one (every file format except xlsx).
 */
function readerCall(format: SqlFormat, source: string, options: string[] = []): string {
  const call = (fn: string, extra: string[] = []) =>
    `${fn}(${[source, ...extra, ...options].join(", ")})`;
  switch (format) {
    case "csv":
      return call("read_csv");
    case "tsv":
      return call("read_csv", ["delim=E'\\t'"]);
    case "parquet":
      return call("read_parquet");
    case "json":
    case "ndjson":
      return call("read_json_auto");
    case "xlsx":
      return call("read_xlsx");
    default:
      throw new ValidationError(`Format ${format} is not file-readable`);
  }
}

/** One stored document behind a binding. */
interface BoundSource {
  /** Drive path. */
  path: string;
  size: number;
  gzip: boolean;
  /** Temp file it was downloaded to. Never shown to the caller. */
  localFile?: string;
}

interface Binding {
  table: string;
  /** Drive path, or the normalized pattern for a glob. */
  path: string;
  format: SqlFormat;
  /** True when bound from a FROM/JOIN path literal (rewritten to the table id). */
  autoBound?: boolean;
  /** True when `path` is a glob: every match is read into one table. */
  glob?: boolean;
  /** Add a `filename` column with each row's drive path. */
  includeFilename?: boolean;
  /** One entry for a document, every match (sorted by path) for a glob. */
  sources: BoundSource[];
}

/**
 * The SELECT that materializes a file-format binding. A glob reads all of its
 * files as one table with columns unified by name. The optional `filename`
 * column carries drive paths; the temp paths DuckDB reads never reach it.
 */
function bindingSelect(b: Binding): string {
  const first = b.sources[0];
  if (!b.glob && !b.includeFilename) {
    return `SELECT * FROM ${readerCall(b.format, lit(first.localFile!))}`;
  }
  if (b.format === "xlsx") {
    // read_xlsx takes one file only: union the per-file reads by column name.
    return b.sources
      .map((s) => {
        const name = b.includeFilename ? `, ${lit(s.path)} AS filename` : "";
        return `SELECT *${name} FROM ${readerCall("xlsx", lit(s.localFile!))}`;
      })
      .join(" UNION ALL BY NAME ");
  }
  const list = `[${b.sources.map((s) => lit(s.localFile!)).join(", ")}]`;
  if (!b.includeFilename) {
    return `SELECT * FROM ${readerCall(b.format, list, ["union_by_name=true"])}`;
  }
  // No ELSE branch: an unmapped value becomes NULL rather than a temp path.
  const cases = b.sources
    .map((s) => `WHEN ${lit(s.localFile!)} THEN ${lit(s.path)}`)
    .join(" ");
  return `SELECT * REPLACE (CASE filename ${cases} END AS filename) FROM ${readerCall(
    b.format,
    list,
    ["union_by_name=true", "filename=true"]
  )}`;
}

/** Replace temp paths in a DuckDB error with the drive paths they hold. */
function scrubTempPaths(message: string, b: Binding, tempDir: string | null): string {
  let out = message;
  for (const s of b.sources) {
    if (s.localFile) out = out.split(s.localFile).join(s.path);
  }
  return tempDir ? out.split(tempDir).join("<tmp>") : out;
}

const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A quoted path literal in table position (after FROM or JOIN), e.g.
// `FROM '/data/sales.csv'`. Restricting to table position means an ordinary
// string value like `WHERE source = '/data/sales.csv'` is never rewritten.
// The second alternative takes a glob without an extension (`'/lake/*'`). Its
// first class excludes the wildcards, so the split point is unique and the
// match stays linear in the literal's length.
const FROM_JOIN_PATH_RE =
  /\b(from|join)\s+(['"])([^'"]+\.[A-Za-z0-9]+(?:\.gz)?|[^'"*?]*[*?][^'"]*)\2/gi;

const GLOB_CHARS_RE = /[*?]/;

/**
 * True when a FROM/JOIN literal is a drive glob. It needs a `/` or a known
 * extension, so a double-quoted identifier like `"t?"` is left alone.
 */
function isGlobLiteral(raw: string): boolean {
  return GLOB_CHARS_RE.test(raw) && (raw.includes("/") || detectSqlFormat(raw) !== null);
}

/**
 * Normalize a glob to an absolute drive path. `.` and `..` segments resolve
 * and stop at the drive root, so `/../*` reads `/*`, never a path outside it.
 * Returns the pattern and its split at the first segment with a wildcard.
 */
function normalizeGlob(raw: string): { pattern: string; prefix: string; rest: string } {
  let pattern = posix.normalize(`/${raw}`);
  if (pattern.length > 1 && pattern.endsWith("/")) pattern = pattern.slice(0, -1);
  // Refuses NUL bytes and `..` hidden behind a backslash separator.
  assertPathInsideDrive(pattern);
  const segments = pattern.slice(1).split("/");
  const idx = segments.findIndex((seg) => GLOB_CHARS_RE.test(seg));
  const head = segments.slice(0, idx);
  return {
    pattern,
    prefix: head.length > 0 ? `/${head.join("/")}/` : "/",
    rest: segments.slice(idx).join("/"),
  };
}

/** Key a FROM/JOIN literal by the drive path or pattern it binds. */
function literalKey(raw: string): string {
  return isGlobLiteral(raw) ? normalizeGlob(raw).pattern : normalizePath(raw);
}

/** True when `path` is a gzipped file and `format` can read gzip. */
function isGzip(path: string, format: SqlFormat): boolean {
  return /\.gz$/i.test(path) && GZIPPABLE.has(format);
}

async function findFileByPath(
  ctx: OpContext,
  path: string
): Promise<{ path: string; size: number } | null> {
  const row = await ctx.db
    .select({ path: schema.files.path, size: schema.files.size })
    .from(schema.files)
    .where(
      and(
        eq(schema.files.driveId, ctx.driveId),
        eq(schema.files.path, path),
        eq(schema.files.isDeleted, false)
      )
    )
    .get();
  return row ?? null;
}

const FILE_FORMAT_LIST = "csv, tsv, parquet, xlsx, json, ndjson";

/** The live documents that each glob pattern of one query matches. */
type ListedGlobs = Map<string, Array<{ path: string; size: number }>>;

/**
 * The live documents that a glob matches, through the `glob` op, sorted by
 * path. More than AGENT_FS_SQL_MAX_GLOB_FILES matches are refused.
 */
async function listGlob(
  ctx: OpContext,
  { pattern, prefix, rest }: ReturnType<typeof normalizeGlob>
): Promise<Array<{ path: string; size: number }>> {
  const maxFiles = envInt("AGENT_FS_SQL_MAX_GLOB_FILES", 200);
  const { matches } = await glob(ctx, { pattern: rest, path: prefix });
  matches.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const found: Array<{ path: string; size: number }> = [];
  for (const m of matches) {
    // The listing comes from storage; only paths with a live document count.
    const file = await findFileByPath(ctx, m.path);
    if (!file) continue;
    found.push({ path: m.path, size: file.size });
    if (found.length > maxFiles) {
      throw new ValidationError(`Glob ${pattern} matches more than ${maxFiles} files`, {
        field: "query",
        suggestion: "Narrow the pattern, or raise AGENT_FS_SQL_MAX_GLOB_FILES on the server",
      });
    }
  }
  return found;
}

/**
 * Resolve a glob into the documents it matches, all of one file format. No
 * match is a NotFoundError; mixed or unknown formats and database formats are
 * refused. `listed` keeps the matches of each pattern for the next table on it.
 */
async function resolveGlob(
  ctx: OpContext,
  raw: string,
  explicitFormat: SqlFormat | undefined,
  listed: ListedGlobs
): Promise<{ pattern: string; format: SqlFormat; sources: BoundSource[] }> {
  const parts = normalizeGlob(raw);
  const { pattern } = parts;
  const found = listed.get(pattern) ?? (await listGlob(ctx, parts));
  listed.set(pattern, found);
  if (found.length === 0) {
    throw new NotFoundError(`No files match ${pattern}`, { path: pattern });
  }

  let format = explicitFormat;
  if (!format) {
    const formats = new Set<SqlFormat>();
    for (const f of found) {
      const detected = detectSqlFormat(f.path);
      if (!detected) {
        throw new ValidationError(
          `Cannot infer format for ${f.path}, matched by ${pattern}`,
          {
            field: "query",
            suggestion: "Narrow the pattern to one extension (e.g. /lake/*.csv), or bind it via `tables` with an explicit format",
          }
        );
      }
      formats.add(detected.format);
    }
    if (formats.size > 1) {
      throw new ValidationError(
        `Glob ${pattern} matches files of more than one format (${[...formats].sort().join(", ")})`,
        {
          field: "query",
          suggestion: "Narrow the pattern to one extension, e.g. /lake/*.csv",
        }
      );
    }
    format = [...formats][0];
  }
  if (!FILE_FORMATS.has(format)) {
    throw new ValidationError(`Glob reads support ${FILE_FORMAT_LIST} files, not ${format}`, {
      field: "query",
      suggestion: "Bind each sqlite or duckdb database by name via `tables`",
    });
  }
  const resolved = format;
  return {
    pattern,
    format: resolved,
    sources: found.map((f) => ({ path: f.path, size: f.size, gzip: isGzip(f.path, resolved) })),
  };
}

/** `pause` gives other requests a turn, and throws once the query has timed out. */
async function collectBindings(
  ctx: OpContext,
  params: SqlParams,
  pause: () => Promise<void>
): Promise<Binding[]> {
  const bindings: Binding[] = [];
  const usedNames = new Set<string>();
  const listed: ListedGlobs = new Map();
  let lookups = 0;
  const findFile = async (path: string) => {
    if (++lookups % LOOKUPS_PER_TURN === 0) await pause();
    return findFileByPath(ctx, path);
  };

  for (const [name, value] of Object.entries(params.tables ?? {})) {
    if (!TABLE_NAME_RE.test(name)) {
      throw new ValidationError(`Invalid table name: ${name}`, {
        field: "tables",
        suggestion: "Table names must match [A-Za-z_][A-Za-z0-9_]*",
      });
    }
    if (usedNames.has(name.toLowerCase())) {
      throw new ValidationError(`Duplicate table name: ${name}`, { field: "tables" });
    }
    usedNames.add(name.toLowerCase());

    const rawPath = typeof value === "string" ? value : value.path;
    const explicitFormat = typeof value === "string" ? undefined : value.format;
    const includeFilename = typeof value === "string" ? false : value.includeFilename === true;

    if (GLOB_CHARS_RE.test(rawPath)) {
      const resolved = await resolveGlob(ctx, rawPath, explicitFormat, listed);
      await pause();
      bindings.push({
        table: name,
        path: resolved.pattern,
        format: resolved.format,
        glob: true,
        includeFilename,
        sources: resolved.sources,
      });
      continue;
    }

    const path = normalizePath(rawPath);
    const detected = detectSqlFormat(path);
    const format = explicitFormat ?? detected?.format;
    if (!format) {
      throw new ValidationError(
        `Cannot infer format for ${path}`,
        {
          field: "tables",
          suggestion:
            "Pass an explicit format: { path, format: \"csv\" | \"tsv\" | \"parquet\" | \"xlsx\" | \"json\" | \"ndjson\" | \"sqlite\" | \"duckdb\" }",
        }
      );
    }

    if (includeFilename && !FILE_FORMATS.has(format)) {
      throw new ValidationError(`includeFilename needs a file format, not ${format}`, {
        field: "tables",
      });
    }

    const file = await findFile(path);
    if (!file) {
      throw new NotFoundError(`File not found: ${path}`, { path });
    }
    bindings.push({
      table: name,
      path,
      format,
      includeFilename,
      sources: [
        {
          path,
          size: file.size,
          // Honor a real .gz suffix even when the format is overridden, so the
          // temp file keeps its .gz extension and DuckDB decompresses it.
          gzip: isGzip(path, format),
        },
      ],
    });
  }

  // Auto-bind drive-path literals that sit in table position, like
  // `SELECT * FROM '/data/sales.csv'`. Only literals that resolve to an existing
  // document are bound; a path that merely appears as a string value elsewhere
  // (e.g. `WHERE source = '/data/sales.csv'`) is never matched here. A glob
  // literal binds every match, and fails when nothing matches.
  const seenPaths = new Set<string>();
  let docIdx = 1;
  const nextName = () => {
    let name = `doc_${docIdx++}`;
    while (usedNames.has(name)) name = `doc_${docIdx++}`;
    usedNames.add(name);
    return name;
  };
  for (const match of params.query.matchAll(FROM_JOIN_PATH_RE)) {
    const raw = match[3];
    if (isGlobLiteral(raw)) {
      const key = literalKey(raw);
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      const resolved = await resolveGlob(ctx, raw, undefined, listed);
      await pause();
      bindings.push({
        table: nextName(),
        path: resolved.pattern,
        format: resolved.format,
        autoBound: true,
        glob: true,
        sources: resolved.sources,
      });
      continue;
    }
    if (GLOB_CHARS_RE.test(raw)) continue;

    const detected = detectSqlFormat(raw);
    if (!detected || !FILE_FORMATS.has(detected.format)) continue;

    const path = normalizePath(raw);
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);

    const file = await findFile(path);
    if (!file) continue;

    bindings.push({
      table: nextName(),
      path,
      format: detected.format,
      autoBound: true,
      sources: [{ path, size: file.size, gzip: detected.gzip }],
    });
  }

  return bindings;
}

/**
 * Convert DuckDB result values into JSON-safe values:
 * BIGINT -> number (or string when outside the safe integer range),
 * DECIMAL -> number, LIST/ARRAY -> array, STRUCT -> object, MAP -> entry list,
 * BLOB -> placeholder, everything else (timestamps, dates, uuid, ...) -> string.
 */
function toJsonValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === "bigint") {
    const b = v as bigint;
    return b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(b)
      : b.toString();
  }
  if (t === "number" || t === "string" || t === "boolean") return v;
  if (v instanceof Uint8Array) return `<blob ${v.byteLength} bytes>`;
  const obj = v as Record<string, unknown>;
  if (typeof (obj as { toDouble?: unknown }).toDouble === "function") {
    return (obj as { toDouble: () => number }).toDouble();
  }
  if (obj.bytes instanceof Uint8Array) {
    return `<blob ${obj.bytes.byteLength} bytes>`;
  }
  if (Array.isArray(obj.items)) {
    return obj.items.map(toJsonValue);
  }
  if (Array.isArray(obj.entries)) {
    return obj.entries.map((e: { key: unknown; value: unknown }) => ({
      key: toJsonValue(e.key),
      value: toJsonValue(e.value),
    }));
  }
  if (obj.entries && typeof obj.entries === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(obj.entries as Record<string, unknown>)) {
      out[k] = toJsonValue(val);
    }
    return out;
  }
  return String(v);
}

/** Approximate JSON size of a string in UTF-8 bytes, counting escapes. */
function jsonStringSize(s: string): number {
  let n = s.length + 2;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20) n += 5; // worst case \uXXXX
    else if (c === 0x22 || c === 0x5c) n += 1; // \" and \\
    else if (c >= 0x800) n += 2; // 3 UTF-8 bytes (a surrogate pair totals 4)
    else if (c >= 0x80) n += 1; // 2 UTF-8 bytes
  }
  return n;
}

/** Approximate JSON size of a value produced by toJsonValue. */
function jsonSize(v: unknown): number {
  if (typeof v === "string") return jsonStringSize(v);
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + jsonSize(x) + 1, 2);
  if (v && typeof v === "object") {
    let n = 2;
    for (const [k, x] of Object.entries(v)) n += k.length + 4 + jsonSize(x);
    return n;
  }
  return 8;
}

/** Bytes left for the result, and the point where the event loop gets its next turn. */
interface ResultBudget {
  left: number;
  pauseAt: number;
}

const newBudget = (bytes: number): ResultBudget => ({ left: bytes, pauseAt: bytes - RESULT_BYTES_PER_TURN });

/** True when the event loop is due a turn, and sets the point of the next one. */
function turnIsDue(budget: ResultBudget): boolean {
  if (budget.left > budget.pauseAt) return false;
  budget.pauseAt = budget.left - RESULT_BYTES_PER_TURN;
  return true;
}

/**
 * Takes the size of a column type's name from the budget, before the name is
 * built: the name of an ENUM lists all of its values. Like `cellToJson`, it
 * yields where the caller should let other requests run, and it stops when
 * nothing is left.
 */
function* chargeType(type: DuckDBLogicalType, budget: ResultBudget): Generator<void, void> {
  if (turnIsDue(budget)) yield;
  budget.left -= 8;
  if ("valueCount" in type) {
    const { valueCount } = type as DuckDBEnumLogicalType;
    for (let i = 0; i < valueCount && budget.left >= 0; i++) {
      if (turnIsDue(budget)) yield;
      budget.left -= jsonStringSize((type as DuckDBEnumLogicalType).value(i)) + 2;
    }
  } else if ("entryCount" in type) {
    const struct = type as DuckDBStructLogicalType;
    for (let i = 0; i < struct.entryCount && budget.left >= 0; i++) {
      budget.left -= jsonStringSize(struct.entryName(i));
      yield* chargeType(struct.entryLogicalType(i), budget);
    }
  } else if ("memberCount" in type) {
    const union = type as DuckDBUnionLogicalType;
    for (let i = 0; i < union.memberCount && budget.left >= 0; i++) {
      budget.left -= jsonStringSize(union.memberTag(i));
      yield* chargeType(union.memberLogicalType(i), budget);
    }
  } else if ("valueType" in type) {
    // LIST, ARRAY and MAP. Only a MAP has a key type.
    const { keyType, valueType } = type as DuckDBMapLogicalType;
    if (keyType) yield* chargeType(keyType, budget);
    yield* chargeType(valueType, budget);
  }
}

const isNested = (vector: DuckDBVector) => "getItemVector" in vector || "entryVectorAt" in vector;

/** `cellToJson` for a vector that is not nested, without the cost of a generator per value. */
function simpleToJson(vector: DuckDBVector, index: number, budget: ResultBudget): unknown {
  const value = toJsonValue(vector.getItem(index));
  budget.left -= jsonSize(value);
  return value;
}

/**
 * `toJsonValue` of one result cell, which takes the `jsonSize` of the value from
 * the budget. It yields where the caller should let other requests run, and it
 * stops when nothing is left, so one list of millions of items neither blocks
 * the server nor is converted to the end.
 * shortcut: MAP, ARRAY, UNION, VARIANT and row(...) values convert in one step; walk them
 * here too if a query with a huge one stalls the server.
 */
function* cellToJson(vector: DuckDBVector, index: number, budget: ResultBudget): Generator<void, unknown> {
  if (turnIsDue(budget)) yield;
  const items = (vector as Partial<DuckDBListVector>).getItemVector?.(index);
  if (items) {
    budget.left -= 2;
    const list: unknown[] = [];
    const nested = isNested(items);
    for (let i = 0; i < items.itemCount && budget.left >= 0; i++) {
      if (turnIsDue(budget)) yield;
      list.push(nested ? yield* cellToJson(items, i, budget) : simpleToJson(items, i, budget));
      budget.left -= 1;
    }
    return list;
  }
  const struct = vector as DuckDBStructVector;
  if (struct.entryVectorAt && struct.isItemValid(index)) {
    const { entryNames } = struct.type;
    budget.left -= 2;
    const row: Record<string, unknown> = {};
    for (let i = 0; i < entryNames.length && budget.left >= 0; i++) {
      // An object cannot hold a field of this name, so the result never had it.
      if (entryNames[i] === "__proto__") continue;
      row[entryNames[i]] = yield* cellToJson(struct.entryVectorAt(i), index, budget);
      budget.left -= entryNames[i].length + 4;
    }
    return row;
  }
  return simpleToJson(vector, index, budget);
}

// Each query opens its own DuckDB instance with its own memory limit, so the
// number in flight is what bounds the process total.
let activeQueries = 0;

/**
 * Ends the last result of a connection. A streamed result that was not read to
 * the end keeps the database in memory until it is garbage collected.
 */
async function endResult(conn: DuckDBConnection, result: DuckDBResult): Promise<void> {
  if (!result.isStreaming) return;
  conn.interrupt();
  try {
    // A chunk that was ready before the interrupt still arrives.
    while ((await result.fetchChunk())?.rowCount);
  } catch {
    // The interrupt.
  }
}

/** The error for a load or query over the memory limit, or null for any other DuckDB error. */
function outOfMemoryError(message: string, prefix = ""): ValidationError | null {
  if (!message.startsWith("Out of Memory Error")) return null;
  // The other lines advise SET statements that the locked configuration refuses.
  return new ValidationError(prefix + message.split("\n")[0], {
    suggestion:
      "Use a smaller file or fewer columns and rows, or raise AGENT_FS_SQL_MEMORY_LIMIT on the server",
  });
}

function wrapDuckDbError(err: unknown, timedOut: boolean, timeoutMs: number): ValidationError {
  if (timedOut) {
    return new ValidationError(`Query timed out after ${timeoutMs}ms`, {
      suggestion: "Simplify the query or reduce the amount of data it scans",
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  const outOfMemory = outOfMemoryError(message);
  if (outOfMemory) return outOfMemory;
  if (/disabled by configuration|has been locked|external access/i.test(message)) {
    return new ValidationError(message, {
      suggestion:
        "Queries can only access bound documents. Reference documents by drive path (e.g. FROM '/data/sales.csv') or bind them via `tables` — and check the path exists with `ls`.",
    });
  }
  return new ValidationError(message);
}

/**
 * Run a DuckDB SQL query over documents stored in the drive.
 *
 * Security model (the hosted API is multitenant, so user SQL is untrusted):
 * all referenced documents are materialized into in-memory tables during a
 * setup phase, then the local filesystem is disabled and the configuration is
 * locked BEFORE any user SQL runs. SQLite databases are converted through a
 * separate bridge instance because the sqlite extension performs its own file
 * I/O and bypasses DuckDB's filesystem sandbox — the instance that executes
 * user SQL never loads it.
 */
export async function sql(ctx: OpContext, params: SqlParams): Promise<SqlResult> {
  const maxConcurrent = envInt("AGENT_FS_SQL_MAX_CONCURRENT", 4);
  if (activeQueries >= maxConcurrent) {
    throw new ValidationError(`Too many SQL queries running (limit ${maxConcurrent})`, {
      suggestion: "Retry when a running query finishes",
    });
  }
  activeQueries++;
  try {
    return await runSql(ctx, params);
  } finally {
    activeQueries--;
  }
}

async function runSql(ctx: OpContext, params: SqlParams): Promise<SqlResult> {
  const started = Date.now();
  const maxRows = params.maxRows ?? DEFAULT_MAX_ROWS;
  const timeoutMs = envInt("AGENT_FS_SQL_TIMEOUT_MS", 30_000);
  const maxFileBytes = envInt("AGENT_FS_SQL_MAX_FILE_BYTES", 256 * 1024 * 1024);
  const maxResultBytes = envInt("AGENT_FS_SQL_MAX_RESULT_BYTES", 16 * 1024 * 1024);

  const maxTotalBytes = envInt("AGENT_FS_SQL_MAX_TOTAL_BYTES", 512 * 1024 * 1024);

  const { DuckDBInstance } = await import("@duckdb/node-api");

  let tempDir: string | null = null;
  let instance: Awaited<ReturnType<typeof DuckDBInstance.create>> | null = null;
  let conn: DuckDBConnection | null = null;
  let result: DuckDBResult | null = null;
  // The bridge runs on its own connection; track it so the deadline can
  // interrupt an in-flight sqlite -> parquet COPY too.
  let bridgeConn: { interrupt: () => void } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  // Arm the deadline before any work so it covers the whole operation —
  // downloads, extension loads, the sqlite bridge, and materialization — not
  // just the final query. Interrupting the active connection stops in-flight
  // DuckDB work; the boundary checks below stop between phases (e.g. during S3
  // I/O, where there is no connection to interrupt).
  let timedOut = false;
  const downloadAbort = new AbortController();
  const timeoutError = () =>
    new ValidationError(`Query timed out after ${timeoutMs}ms`, {
      suggestion: "Reduce the amount of data the query loads or scans",
    });
  // Rejects at the deadline, so a phase with nothing to interrupt (the glob
  // listing) still ends the operation and frees its concurrency slot.
  let rejectAtDeadline: (err: Error) => void = () => {};
  const deadline = new Promise<never>((_, reject) => {
    rejectAtDeadline = reject;
  });
  deadline.catch(() => {});
  timer = setTimeout(() => {
    timedOut = true;
    rejectAtDeadline(timeoutError());
    // Abort in-flight S3 downloads and interrupt active DuckDB connections.
    downloadAbort.abort();
    for (const c of [conn, bridgeConn]) {
      try {
        c?.interrupt();
      } catch {
        // ignore — not connected yet, or already closed
      }
    }
  }, timeoutMs);
  const checkTimeout = () => {
    if (timedOut) throw timeoutError();
  };

  try {
    // --- Binding phase: resolve paths and list globs, bounded by the deadline ---
    const listing = collectBindings({ ...ctx, signal: downloadAbort.signal }, params, async () => {
      await nextTurn();
      checkTimeout();
    });
    listing.catch(() => {});
    const bindings = await Promise.race([listing, deadline]);
    let totalBytes = 0;
    for (const b of bindings) {
      for (const s of b.sources) {
        if (s.size > maxFileBytes) {
          throw new ValidationError(
            `File too large for SQL: ${s.path} (${s.size} bytes, limit ${maxFileBytes})`,
            { suggestion: "Raise AGENT_FS_SQL_MAX_FILE_BYTES on the server if needed" }
          );
        }
        totalBytes += s.size;
      }
    }
    if (totalBytes > maxTotalBytes) {
      throw new ValidationError(
        `Documents too large for SQL: ${totalBytes} bytes in total, limit ${maxTotalBytes}`,
        {
          suggestion:
            "Bind fewer or smaller documents (narrow the glob), or raise AGENT_FS_SQL_MAX_TOTAL_BYTES on the server",
        }
      );
    }

    // --- Download phase ---
    if (bindings.length > 0) {
      tempDir = await mkdtemp(join(tmpdir(), "agent-fs-sql-"));
      for (let i = 0; i < bindings.length; i++) {
        const b = bindings[i];
        // Each document, including every glob match, gets its own temp file.
        for (let j = 0; j < b.sources.length; j++) {
          const s = b.sources[j];
          const ext = LOCAL_EXT[b.format] + (s.gzip ? ".gz" : "");
          const localFile = join(tempDir, `t${i}_${j}${ext}`);
          try {
            const obj = await ctx.s3.getObject(
              getS3Key(ctx.orgId, ctx.driveId, s.path),
              undefined,
              { abortSignal: downloadAbort.signal }
            );
            await writeFile(localFile, obj.body);
          } catch (err: unknown) {
            // A timeout aborts the download — surface it as a clean timeout.
            checkTimeout();
            const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
            if (e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) {
              throw new NotFoundError(`File not found: ${s.path}`, { path: s.path });
            }
            throw err;
          }
          s.localFile = localFile;
          checkTimeout();
        }
      }
    }

    // --- Setup phase: materialize every binding into in-memory tables ---
    instance = await DuckDBInstance.create(":memory:");
    conn = await instance.connect();
    await limitMemory(conn);

    if (bindings.some((b) => b.format === "xlsx")) {
      await conn.run("INSTALL excel");
      await conn.run("LOAD excel");
    }

    const sqliteBindings = bindings.filter((b) => b.format === "sqlite");
    let sqliteTables = new Map<string, Array<{ table: string; parquetFile: string }>>();
    if (sqliteBindings.length > 0 && tempDir) {
      sqliteTables = await bridgeSqliteToParquet(
        DuckDBInstance,
        sqliteBindings,
        tempDir,
        checkTimeout,
        (c) => {
          bridgeConn = c;
        }
      );
    }
    checkTimeout();

    for (const b of bindings) {
      try {
        if (b.format === "sqlite") {
          await conn.run(`CREATE SCHEMA ${qid(b.table)}`);
          for (const { table, parquetFile } of sqliteTables.get(b.table) ?? []) {
            await conn.run(
              `CREATE TABLE ${qid(b.table)}.${qid(table)} AS SELECT * FROM read_parquet(${lit(parquetFile)})`
            );
          }
        } else if (b.format === "duckdb") {
          const alias = `src_${b.table}`;
          await conn.run(`ATTACH ${lit(b.sources[0].localFile!)} AS ${qid(alias)} (READ_ONLY)`);
          const reader = await conn.runAndReadAll(
            `SELECT table_name FROM duckdb_tables() WHERE database_name = ${lit(alias)} AND schema_name = 'main'`
          );
          const tables = reader
            .getRowObjectsJson()
            .map((r) => String(r.table_name));
          if (tables.length === 0) {
            throw new ValidationError(`No tables found in ${b.path}`);
          }
          await conn.run(`CREATE SCHEMA ${qid(b.table)}`);
          for (const table of tables) {
            await conn.run(
              `CREATE TABLE ${qid(b.table)}.${qid(table)} AS SELECT * FROM ${qid(alias)}.main.${qid(table)}`
            );
          }
          await conn.run(`DETACH ${qid(alias)}`);
        } else {
          await conn.run(`CREATE TABLE ${qid(b.table)} AS ${bindingSelect(b)}`);
        }
      } catch (err: unknown) {
        if (err instanceof ValidationError) throw err;
        // A timeout fired mid-materialization surfaces as a clean timeout error.
        checkTimeout();
        const message = scrubTempPaths(
          err instanceof Error ? err.message : String(err),
          b,
          tempDir
        );
        const prefix = `Failed to load ${b.path} as ${b.format}: `;
        throw outOfMemoryError(message, prefix) ?? new ValidationError(prefix + message);
      }
    }
    checkTimeout();

    // DuckDB fills this buffer ahead of the reader, and counts 16 bytes for a string of any
    // length. Below the 32 KB of a full chunk of strings, it holds one such chunk.
    await conn.run("SET streaming_buffer_size='30KB'");

    // --- Lockdown phase: no file or network access for user SQL ---
    await conn.run("SET enable_external_access=false");
    await conn.run("SET disabled_filesystems='LocalFileSystem'");
    await conn.run("SET lock_configuration=true");

    // Everything is materialized in memory — drop the temp files before
    // running any user SQL.
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }

    // --- Query phase ---
    // Rewrite only FROM/JOIN path literals (never value-position strings) to the
    // in-memory table they were bound to.
    const autoBound = new Map(
      bindings.filter((b) => b.autoBound).map((b) => [b.path, b.table])
    );
    const query = params.query.replace(
      FROM_JOIN_PATH_RE,
      (full, kw: string, _q: string, raw: string) => {
        const table = autoBound.get(literalKey(raw));
        return table ? `${kw} ${qid(table)}` : full;
      }
    );

    try {
      const extracted = await conn.extractStatements(query);
      if (extracted.count === 0) {
        throw new ValidationError("Query contains no statements", { field: "query" });
      }
      for (let i = 0; i < extracted.count - 1; i++) {
        const prepared = await extracted.prepare(i);
        // Nobody reads these rows, so a SELECT stops after its first chunk. A
        // statement that changes something is not streamed and runs to its end.
        // Close an unread stream immediately so it does not pin tables past return.
        const prev = await prepared.stream();
        if (prev.isStreaming) prev.closeSync();
      }
      const prepared = await extracted.prepare(extracted.count - 1);
      // Streamed, so DuckDB does not collect the rows past the limits below in memory.
      result = await prepared.stream();

      // Uniquify duplicate column names (e.g. a join projecting two `id`s) so
      // building row objects never drops data by key collision.
      const seenCols = new Map<string, number>();
      const columnBudget = newBudget(MAX_COLUMN_BYTES);
      const columns: SqlColumn[] = [];
      for (let i = 0, count = result.columnCount; i < count; i++) {
        const name = result.columnName(i);
        columnBudget.left -= jsonStringSize(name);
        for (const _ of chargeType(result.columnLogicalType(i), columnBudget)) {
          await nextTurn();
          checkTimeout();
        }
        if (columnBudget.left < 0) {
          throw new ValidationError(
            `The column names and types exceed the size limit (${MAX_COLUMN_BYTES} bytes)`,
            { suggestion: "Select fewer columns, or cast ENUM columns to VARCHAR" }
          );
        }
        const n = seenCols.get(name) ?? 0;
        seenCols.set(name, n + 1);
        columns.push({ name: n === 0 ? name : `${name}_${n + 1}`, type: String(result.columnType(i)) });
      }
      const columnNames = columns.map((c) => c.name);

      // Convert value by value against a byte budget, so a few huge computed
      // values cannot produce an unbounded JSON result. The chunk that DuckDB
      // holds in memory, up to 2,048 rows, is not covered by this budget.
      const budget = newBudget(maxResultBytes);
      let truncated = false;
      const rows: Record<string, unknown>[] = [];
      convert: for (;;) {
        const chunk = await result.fetchChunk();
        if (!chunk || chunk.rowCount === 0) break;
        const vectors = columnNames.map((_, i) => chunk.getColumnVector(i));
        const nested = vectors.map(isNested);
        for (let r = 0; r < chunk.rowCount; r++) {
          truncated = rows.length === maxRows;
          if (truncated) break convert;
          const row: Record<string, unknown> = {};
          for (let i = 0; i < columnNames.length; i++) {
            let value: unknown;
            if (nested[i]) {
              const cell = cellToJson(vectors[i], r, budget);
              let step = cell.next();
              for (; !step.done; step = cell.next()) await nextTurn();
              value = step.value;
            } else {
              if (turnIsDue(budget)) await nextTurn();
              value = simpleToJson(vectors[i], r, budget);
            }
            budget.left -= columnNames[i].length + 4;
            truncated = budget.left < 0;
            if (truncated) break convert;
            row[columnNames[i]] = value;
          }
          rows.push(row);
        }
      }
      if (rows.length === 0 && truncated) {
        throw new ValidationError(
          `Result row exceeds the result size limit (${maxResultBytes} bytes)`,
          {
            suggestion:
              "Select fewer or shorter columns (e.g. left(col, 1000)), or raise AGENT_FS_SQL_MAX_RESULT_BYTES on the server",
          }
        );
      }

      const files: SqlBoundFile[] = bindings.map((b) => ({
        table: b.table,
        path: b.path,
        format: b.format,
        ...(b.glob ? { matches: b.sources.map((s) => s.path) } : {}),
      }));

      return {
        columns,
        rows,
        rowCount: rows.length,
        truncated,
        files,
        elapsedMs: Date.now() - started,
      };
    } catch (err: unknown) {
      if (err instanceof ValidationError) throw err;
      throw wrapDuckDbError(err, timedOut, timeoutMs);
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (conn && result) await endResult(conn, result);
    try {
      conn?.closeSync();
    } catch {
      // ignore
    }
    try {
      instance?.closeSync();
    } catch {
      // ignore
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Convert each table of the given SQLite databases to Parquet files using a
 * throwaway DuckDB instance. Returns binding table name -> entries consumed by
 * the main instance. The bridge instance is the only place the sqlite
 * extension is ever loaded.
 */
async function bridgeSqliteToParquet(
  DuckDBInstance: typeof import("@duckdb/node-api").DuckDBInstance,
  bindings: Binding[],
  tempDir: string,
  checkTimeout: () => void,
  registerConn: (conn: { interrupt: () => void } | null) => void
): Promise<Map<string, Array<{ table: string; parquetFile: string }>>> {
  const result = new Map<string, Array<{ table: string; parquetFile: string }>>();
  const bridge = await DuckDBInstance.create(":memory:");
  const conn = await bridge.connect();
  registerConn(conn);
  try {
    await limitMemory(conn);
    await conn.run("INSTALL sqlite");
    await conn.run("LOAD sqlite");
    for (let i = 0; i < bindings.length; i++) {
      const b = bindings[i];
      try {
        checkTimeout();
        await conn.run(`ATTACH ${lit(b.sources[0].localFile!)} AS src (TYPE sqlite, READ_ONLY)`);
        const reader = await conn.runAndReadAll(
          "SELECT table_name FROM duckdb_tables() WHERE database_name = 'src'"
        );
        const tables = reader.getRowObjectsJson().map((r) => String(r.table_name));
        if (tables.length === 0) {
          throw new ValidationError(`No tables found in ${b.path}`);
        }
        const entries: Array<{ table: string; parquetFile: string }> = [];
        for (let j = 0; j < tables.length; j++) {
          checkTimeout();
          const parquetFile = join(tempDir, `sq_${i}_${j}.parquet`);
          await conn.run(
            `COPY (SELECT * FROM src.${qid(tables[j])}) TO ${lit(parquetFile)} (FORMAT parquet)`
          );
          entries.push({ table: tables[j], parquetFile });
        }
        result.set(b.table, entries);
        await conn.run("DETACH src");
      } catch (err: unknown) {
        if (err instanceof ValidationError) throw err;
        // A timeout interrupt surfaces as a clean timeout error.
        checkTimeout();
        const message = err instanceof Error ? err.message : String(err);
        const prefix = `Failed to load ${b.path} as sqlite: `;
        throw outOfMemoryError(message, prefix) ?? new ValidationError(prefix + message);
      }
    }
  } finally {
    // Stop the deadline from touching a connection we're about to close.
    registerConn(null);
    try {
      conn.closeSync();
    } catch {
      // ignore
    }
    try {
      bridge.closeSync();
    } catch {
      // ignore
    }
  }
  return result;
}
