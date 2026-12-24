import { isatty } from "node:tty";
import { Command } from "commander";
import type { ApiClient } from "../api-client.js";
import { getConfig } from "@/core/config.js";
import opDescriptions from "../op-descriptions.json";
import { diffSourceWarning, outputResult, writeLinkWarnings } from "../formatters.js";
import { stdio } from "../stdio.js";
import { forEachPath } from "../lib/many-paths.js";
import { MULTIPART_THRESHOLD_BYTES, uploadMultipart } from "../lib/multipart-upload.js";

interface OpCommandDef {
  name: string;
  /** Another name that agents type for the same command. */
  alias?: string;
  args: Array<{ name: string; required: boolean }>;
  options: Array<{ flag: string; description: string; parser?: (value: string) => unknown }>;
}

const SINCE_HINT =
  "--since must be a duration (30s, 10m, 2h, 5d, 2w) or an ISO-8601 date";

/** True for a numeric string that `new Date(n)` can represent. */
function isEpochSince(value: string): boolean {
  const numeric = Number(value);
  return (
    /^[+-]?\d+(?:\.\d+)?$/.test(value) &&
    Number.isFinite(numeric) &&
    !Number.isNaN(new Date(numeric).getTime())
  );
}

const SINCE_UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/**
 * True when the server's `z.coerce.date()` will accept the value: an ISO-8601
 * date, a date-like string `Date.parse` understands, or an epoch number in the
 * representable Date range.
 */
export function isParseableSince(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "") return false;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return isEpochSince(trimmed);
  return !Number.isNaN(Date.parse(trimmed));
}

/**
 * Resolve a relative duration shorthand (e.g. "1h", "24h", "7d", "30m", "1w")
 * to an absolute ISO-8601 timestamp (now minus the duration). The `recent` op's
 * `since` field is a coerced Date server-side (`z.coerce.date()`), so durations
 * must be resolved client-side — `new Date("1h")` is an Invalid Date.
 *
 * Two inputs are rejected instead of reaching the server:
 *
 * - A value that is neither a duration nor a parseable date (`90min`, `1.5h`,
 *   `yesterday`). `new Date("yesterday")` is an Invalid Date, so these only
 *   ever produced a bare "since: Invalid date" 400 that named none of the
 *   forms that actually work.
 * - An out-of-range duration or epoch. `toISOString()` on an Invalid Date
 *   throws RangeError, and a JSON string epoch such as `"1700000000000"` is
 *   rejected by the recent schema.
 *
 * Valid epochs are returned as JSON numbers. Date strings are returned trimmed;
 * otherwise an epoch-as-string or space-padded ISO value reached the server in
 * a shape it rejects.
 */
export function resolveSinceDuration(value: string): string | number {
  const trimmed = value.trim();
  const match = /^(\d+)\s*([smhdw])$/i.exec(trimmed);
  if (!match) {
    // An ISO-8601 year ("2026", expanded "+002026") means Jan 1 of that year, not epoch ms.
    if (/^(\d{4}|[+-]\d{6})$/.test(trimmed)) return trimmed;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed) && isEpochSince(trimmed)) {
      return Number(trimmed);
    }
    if (isParseableSince(trimmed)) return trimmed;
    throw new Error(SINCE_HINT);
  }
  const amount = parseInt(match[1], 10);
  const unitMs = SINCE_UNIT_MS[match[2].toLowerCase()];
  const resolved = new Date(Date.now() - amount * unitMs);
  if (Number.isNaN(resolved.getTime())) {
    throw new Error(SINCE_HINT);
  }
  return resolved.toISOString();
}

/** Commander parser for `recent --since`; rejects before root preAction. */
export function parseSinceOption(value: string): string | number {
  try {
    return resolveSinceDuration(value);
  } catch (err: any) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

/**
 * Strictly parse a numeric CLI flag value. Unlike the bare `parseInt` this
 * replaces, it rejects non-numeric input ("abc" — `parseInt` yields NaN, which
 * serializes to `null` on the wire; `share-create --expires-in abc` then meant
 * "never expires") and values with trailing garbage ("2x" was silently read
 * as 2). Returns `null` when the value is not a whole decimal integer that
 * fits the safe range — arbitrarily long digit strings reach the request as
 * `Infinity` or a rounded value (both silently corrupt it).
 */
export function parseNumericFlag(value: string): number | null {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  return /^[+-]?\d+$/.test(trimmed) && Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Same check as {@link parseNumericFlag}, for commands that own their own
 * argument parsing instead of going through the shared op-command loop. Prints
 * the one-line error the shared loop prints and exits 1, so the value is
 * rejected before any request is sent rather than reaching the server as
 * `null` (a schema error that never names the flag) or a truncated integer.
 */
export function parseNumericFlagOrExit(value: unknown, flag: string): number {
  const parsed = parseNumericFlag(String(value));
  if (parsed === null) {
    console.error(`Error: --${flag} expects an integer, got "${value}"`);
    process.exit(1);
  }
  return parsed;
}

/** Commander option parser: validate during argument parsing, before preAction. */
export function numericOption(flag: string): (value: string) => number {
  return (value: string) => parseNumericFlagOrExit(value, flag);
}

/** Copy of the registry's descriptions, written by scripts/sync-openapi.ts: importing the registry loads all of core. */
export const OP_DESCRIPTIONS: Record<string, string> = opDescriptions;

const OP_COMMANDS: OpCommandDef[] = [
  { name: "write", args: [{ name: "path", required: true }], options: [{ flag: "--content <text>", description: "File content (reads stdin if omitted)" }, { flag: "--file <path>", description: "Read bytes from a local file and upload without text decoding" }, { flag: "-m, --message <msg>", description: "Version message" }, { flag: "--expected-version <n>", description: "Fail if file is not at this version (optimistic concurrency)" }] },
  { name: "cat", alias: "read", args: [{ name: "path", required: true }], options: [{ flag: "--offset <n>", description: "Line offset" }, { flag: "--limit <n>", description: "Max lines (default: 200 when stdout is a TTY, unlimited when piped/redirected)" }, { flag: "--raw", description: "Exact stored bytes: no line-number gutter" }] },
  { name: "edit", args: [{ name: "path", required: true }], options: [{ flag: "--old <string>", description: "Text to replace" }, { flag: "--new <string>", description: "Replacement text" }, { flag: "-m, --message <msg>", description: "Version message" }] },
  { name: "append", args: [{ name: "path", required: true }], options: [{ flag: "--content <text>", description: "Content to append" }, { flag: "-m, --message <msg>", description: "Version message" }] },
  { name: "ls", alias: "list", args: [{ name: "path", required: false }], options: [] },
  { name: "stat", args: [{ name: "path", required: true }], options: [] },
  { name: "reveal", args: [{ name: "path", required: true }], options: [] },
  { name: "rm", args: [{ name: "path", required: true }], options: [] },
  { name: "mv", args: [{ name: "from", required: true }, { name: "to", required: true }], options: [{ flag: "-m, --message <msg>", description: "Version message" }] },
  { name: "cp", args: [{ name: "from", required: true }, { name: "to", required: true }], options: [] },
  { name: "tail", args: [{ name: "path", required: true }], options: [{ flag: "-n, --lines <n>", description: "Number of lines (default: 20)" }] },
  { name: "log", args: [{ name: "path", required: true }], options: [{ flag: "--limit <n>", description: "Max entries" }] },
  { name: "diff", args: [{ name: "path", required: true }], options: [{ flag: "--v1 <n>", description: "First version" }, { flag: "--v2 <n>", description: "Second version" }] },
  { name: "revert", args: [{ name: "path", required: true }], options: [{ flag: "--to <n>", description: "Version to revert to" }] },
  { name: "recent", args: [{ name: "path", required: false }], options: [{ flag: "--since <duration>", description: "Time filter (e.g., 1h, 24h)", parser: parseSinceOption }, { flag: "--limit <n>", description: "Max entries" }] },
  { name: "grep", args: [{ name: "pattern", required: true }, { name: "path", required: true }], options: [] },
  { name: "fts", args: [{ name: "pattern", required: true }], options: [{ flag: "--path <prefix>", description: "Path prefix filter" }] },
  { name: "search", args: [{ name: "query", required: true }], options: [{ flag: "--limit <n>", description: "Max results" }] },
  { name: "vec-search", args: [{ name: "query", required: true }], options: [{ flag: "--limit <n>", description: "Max results" }] },
  { name: "reindex", args: [], options: [{ flag: "--path <path>", description: "Only this file or folder" }] },
  { name: "tree", args: [{ name: "path", required: false }], options: [{ flag: "--depth <n>", description: "Max recursion depth" }] },
  { name: "glob", args: [{ name: "pattern", required: true }], options: [{ flag: "--path <prefix>", description: "Path prefix filter" }] },
  { name: "find", args: [{ name: "query", required: true }], options: [{ flag: "--path <prefix>", description: "Path prefix filter" }, { flag: "--limit <n>", description: "Max results (default: 50)" }] },
  {
    name: "signed-url",
    args: [{ name: "path", required: true }],
    options: [
      { flag: "--expires-in <seconds>", description: "Expiry in seconds (default: 86400 = 24h)" },
      { flag: "--inline", description: "Ask the browser to render the file instead of downloading it (Content-Disposition: inline)" },
    ],
  },
  {
    name: "share-create",
    args: [{ name: "path", required: true }],
    options: [
      { flag: "--expires-in <seconds|never>", description: "Expiry in seconds (default: 86400 = 24h, max: 604800 = 7d), or never: no time limit (share-revoke and --max-views still end the link)" },
      { flag: "--max-views <n>", description: "Limit how many times the page can be opened" },
      { flag: "--one-off", description: "Single-use link (same as --max-views 1)" },
      { flag: "--generate-password", description: "Protect the file link with a generated password, printed once. Send it through a different channel than the link" },
      { flag: "--password <password>", description: "Protect the file link with this password (8-256 characters). Prefer --password-stdin, which keeps it out of shell history" },
      { flag: "--password-stdin", description: "Read the password from the first line of stdin" },
    ],
  },
  {
    name: "share-revoke",
    args: [{ name: "id", required: false }],
    options: [
      { flag: "--token <token-or-url>", description: "Revoke by share token or the full share URL" },
      { flag: "--path <path>", description: "Revoke every share link of this file" },
    ],
  },
  { name: "favorite-add", args: [{ name: "path", required: true }], options: [] },
  { name: "favorite-remove", args: [{ name: "path", required: true }], options: [] },
  { name: "favorite-list", args: [], options: [] },
  {
    name: "share-list",
    args: [{ name: "path", required: false }],
    options: [
      { flag: "--mine", description: "Your own links across every drive of this org you are a member of" },
      { flag: "--include-inactive", description: "Also list revoked, expired and used-up links" },
      { flag: "--limit <n>", description: "Max links to return (default 100, max 500)" },
      { flag: "--offset <n>", description: "Skip this many links (for paging)" },
    ],
  },
];

/** Commands that take several paths and send one request for each. */
const MANY_PATHS = new Set(["cat", "ls", "stat"]);

export function registerOpCommands(
  program: Command,
  client: ApiClient,
  getOrgId: () => string | Promise<string>,
  getDriveId?: (orgId?: string) => string | Promise<string>,
  only?: string
) {
  for (const def of OP_COMMANDS) {
    if (only && only !== def.name && only !== def.alias) continue;
    const cmd = new Command(def.name).description(OP_DESCRIPTIONS[def.name] ?? def.name);
    if (def.alias) cmd.alias(def.alias);

    for (const arg of def.args) {
      const name = MANY_PATHS.has(def.name) ? `${arg.name}...` : arg.name;
      cmd.argument(arg.required ? `<${name}>` : `[${name}]`);
    }

    for (const opt of def.options) {
      if (opt.parser) {
        cmd.option(opt.flag, opt.description, opt.parser);
      } else {
        cmd.option(opt.flag, opt.description);
      }
    }

    if (def.name === "cat") {
      cmd.addHelpText(
        "after",
        "\nFor a complete, byte-exact read (e.g. before parsing as CSV/JSON), prefer:\n  agent-fs download <path> -o <file>\n"
      );
    }

    cmd.action(async (...actionArgs: any[]) => {
      const opts = actionArgs[actionArgs.length - 2];
      const params: Record<string, any> = { ...opts };
      let rawWriteBytes: Uint8Array<ArrayBuffer> | null = null;
      // Over MULTIPART_THRESHOLD_BYTES: sent in parts, read from disk one part at a time.
      let largeWrite: Blob | null = null;

      // One path runs exactly like every other command; only two or more use `paths`.
      let paths: string[] = [];
      if (MANY_PATHS.has(def.name)) {
        paths = actionArgs[0];
        actionArgs[0] = paths[0];
      }

      // Map positional args
      for (let i = 0; i < def.args.length; i++) {
        if (actionArgs[i] !== undefined) {
          params[def.args[i].name] = actionArgs[i];
        }
      }

      if (def.name === "write") {
        if (params.file && params.content !== undefined) {
          console.error("Error: use either --file or --content, not both");
          process.exit(1);
        }

        if (params.file) {
          const file = Bun.file(params.file);
          if (file.size > MULTIPART_THRESHOLD_BYTES) largeWrite = file;
          else rawWriteBytes = new Uint8Array(await file.arrayBuffer());
          delete params.file;
        } else if (params.content === undefined && !process.stdin.isTTY) {
          rawWriteBytes = new Uint8Array(await Bun.stdin.arrayBuffer());
          if (rawWriteBytes.byteLength > MULTIPART_THRESHOLD_BYTES) largeWrite = new Blob([rawWriteBytes]);
        }
      }

      // Handle stdin for append. `write` uses the raw route for stdin so
      // piped bytes are preserved for images, PDFs, archives, and text alike.
      if (def.name === "append" && params.content === undefined) {
        if (!process.stdin.isTTY) {
          params.content = await Bun.stdin.text();
        } else {
          console.error("Error: --content required (or pipe content via stdin)");
          process.exit(1);
        }
      }

      if (def.name === "write" && params.content === undefined && rawWriteBytes === null && largeWrite === null) {
        console.error("Error: --content or --file required (or pipe content via stdin)");
        process.exit(1);
      }

      // Map CLI flag names to Zod schema field names
      if (params["expected-version"] !== undefined) {
        params.expectedVersion = params["expected-version"];
        delete params["expected-version"];
      }
      if (params["old"] !== undefined) {
        params.old_string = params["old"];
        delete params["old"];
      }
      if (params["new"] !== undefined) {
        params.new_string = params["new"];
        delete params["new"];
      }
      if (def.name === "revert" && params["to"] !== undefined) {
        params.version = params["to"];
        delete params["to"];
      }

      if (params["expires-in"] !== undefined) {
        params.expiresIn = def.name === "share-create" && params["expires-in"] === "never" ? null : params["expires-in"];
        delete params["expires-in"];
      }
      // Commander camel-cases `--expires-in` to `expiresIn`, so the kebab-case
      // branch above never fires in real CLI runs; without this normalization
      // `share-create --expires-in never` reaches the numeric loop below and
      // exits 1, breaking both never-expiry E2E scenarios.
      if (def.name === "share-create" && params.expiresIn === "never") {
        params.expiresIn = null;
      }
      // `--one-off` is sugar for `--max-views 1` (commander camel-cases it).
      if (params.oneOff !== undefined) {
        if (params.oneOff) params.maxViews = 1;
        delete params.oneOff;
      }
      if (def.name === "share-create") {
        const sources = [params.password !== undefined, params.passwordStdin === true, params.generatePassword === true];
        if (sources.filter(Boolean).length > 1) {
          console.error("Error: use only one of --password, --password-stdin and --generate-password");
          process.exit(1);
        }
        if (params.passwordStdin) {
          params.password = (await Bun.stdin.text()).split(/\r?\n/)[0];
        }
        delete params.passwordStdin;
      }
      // `share-list --mine` selects the cross-drive scope.
      if (def.name === "share-list" && params.mine !== undefined) {
        if (params.mine) params.scope = "mine";
        delete params.mine;
      }
      // `--inline` is a boolean flag; the op takes an explicit disposition.
      if (params.inline !== undefined) {
        if (params.inline) params.disposition = "inline";
        delete params.inline;
      }

      for (const key of ["offset", "limit", "lines", "v1", "v2", "version", "expectedVersion", "depth", "expiresIn", "maxViews"]) {
        if (params[key] !== undefined && params[key] !== null) {
          const parsed = parseNumericFlag(String(params[key]));
          if (parsed === null) {
            const flag = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
            console.error(`Error: --${flag} expects an integer, got "${params[key]}"`);
            process.exit(1);
          }
          params[key] = parsed;
        }
      }

      // `recent --since` advertises a duration shorthand (1h, 24h, 7d); the
      // server coerces `since` to a Date, so resolve durations to an absolute
      // ISO timestamp here. ISO/epoch values pass through unchanged. Guarded
      // here because the move to the top-level try would mean a bad duration
      // is reported as a connect/daemon failure, and a rejection has to exit 1
      // with the reason in place — before any request goes out.
      if (def.name === "recent" && typeof params.since === "string") {
        try {
          params.since = resolveSinceDuration(params.since);
        } catch (err: any) {
          console.error(`Error: ${err.message}`);
          process.exit(1);
        }
      }

      // `--raw` is CLI-only display sugar (skip the line-number gutter); the
      // op schema doesn't know about it.
      const catRaw = def.name === "cat" && params.raw === true;
      if (def.name === "cat") {
        delete params.raw;
      }

      // The op's own default (200 lines, see packages/core/src/ops/cat.ts)
      // is meant for an interactive human glancing at a terminal. A pipe or
      // redirect is almost always "give me the whole file" — piping or
      // redirecting truncated content is what caused real data loss (issue
      // #25), so only apply the silent default when stdout is a TTY.
      // isatty, not process.stdout.isTTY: that loads the stream code, about 9 ms
      // of CPU for every op.
      const catStdoutIsTty = isatty(1);
      if (def.name === "cat" && params.limit === undefined && !catStdoutIsTty) {
        params.limit = Number.MAX_SAFE_INTEGER;
      }

      const warnTruncated = (result: any, label = "") => {
        if (def.name === "cat" && result?.truncated) {
          // Always surfaced on stderr — even in --json mode — so a
          // truncated read is never mistaken for a complete one and never
          // contaminates stdout (piped/redirected consumers see only the
          // content or the JSON document, never this marker).
          const shown = result.content ? String(result.content).split("\n").length : 0;
          console.error(`${label}truncated: showing ${shown} of ${result.totalLines} lines (use --limit)`);
        }
      };
      const print = (result: any) => {
        if (def.name === "cat" && !program.opts().json && (catRaw || !catStdoutIsTty)) {
          // Raw / non-TTY reads: exact stored bytes, no line-number gutter,
          // and no synthesized trailing newline (writeStdoutRaw preserves
          // EOF exactly as stored — see PR #27 review). Between two headers the
          // text ends its line, so the next header or error starts a new one.
          const content = result.content ?? "";
          if (paths.length > 1) stdio.writeStdout(content);
          else stdio.writeStdoutRaw(content);
        } else {
          outputResult(def.name, result, program.opts().json);
        }
      };

      try {
        const orgId = await getOrgId();
        const driveId = program.opts().drive ?? getConfig().defaultDrive;
        if (driveId) {
          params.driveId = driveId;
        }

        if (def.name === "write" && (rawWriteBytes !== null || largeWrite !== null)) {
          if (!getDriveId) {
            throw new Error("Cannot resolve drive context for raw upload");
          }
          const rawDriveId = await getDriveId(orgId);
          const multipart = (blob: Blob) => uploadMultipart(client, orgId, rawDriveId, params.path, blob, {
            message: params.message,
            expectedVersion: params.expectedVersion,
            onPart: process.stderr.isTTY
              ? (done, total) => process.stderr.write(`\ruploaded ${done}/${total} parts${done === total ? "\n" : ""}`)
              : undefined,
          });
          const putRaw = (bytes: Uint8Array<ArrayBuffer>) => client.putRaw(orgId, rawDriveId, params.path, bytes, {
            ifMatch: params.expectedVersion,
            message: params.message,
          });
          let result;
          if (largeWrite !== null) {
            result = await multipart(largeWrite).catch(async (err) => {
              // Local-disk storage has no presigned uploads: fall back to one raw PUT.
              if (err?.code !== "UNSUPPORTED_OPERATION") throw err;
              return putRaw(rawWriteBytes ?? new Uint8Array(await largeWrite!.arrayBuffer()));
            });
          } else {
            const bytes = rawWriteBytes!;
            result = await putRaw(bytes).catch((err) => {
              // A server with a raw cap below the threshold: retry in parts.
              if (err?.status !== 413) throw err;
              return multipart(new Blob([bytes]));
            });
          }
          for (const warning of writeLinkWarnings(result)) console.error(warning);
          outputResult(def.name, result, program.opts().json);
          return;
        }

        if (paths.length > 1) {
          let blankLine = "";
          await forEachPath(
            paths,
            program.opts().json,
            (path) => client.callOp(orgId, def.name, { ...params, path }),
            (path, result) => {
              const json = program.opts().json;
              if (!json) stdio.writeStdout(`${blankLine}==> ${path} <==`);
              blankLine = "\n";
              warnTruncated(result, `${path}: `);
              if (!json) print(result);
            }
          );
          return;
        }

        const result = await client.callOp(orgId, def.name, params);

        if (def.name === "write") {
          // stderr even in --json mode: stdout stays the result document.
          for (const warning of writeLinkWarnings(result)) console.error(warning);
        }

        warnTruncated(result);

        if (def.name === "diff") {
          // stderr even in --json mode, like the cat truncation marker: an
          // uncompared diff must never pass for a clean one.
          const warning = diffSourceWarning(result);
          if (warning) console.error(warning);
        }

        print(result);
      } catch (err: any) {
        if (err?.cause?.code === "ECONNREFUSED" || err?.message?.includes("fetch failed")) {
          console.error(
            "Cannot connect to agent-fs daemon.\n" +
            "Start with: agent-fs daemon start\n" +
            "Or set AGENT_FS_API_URL to connect to a remote server."
          );
          process.exit(1);
        }
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

    program.addCommand(cmd);
  }
}
