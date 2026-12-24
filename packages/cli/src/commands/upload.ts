import { statSync } from "node:fs";
import { basename } from "node:path";
import { Command } from "commander";
import { shellQuote } from "@/core/ops/paths.js";

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/**
 * The `write` command that someone who typed `upload` or `put` needs. The two
 * paths come in either order, so the one that is a file on this disk is the
 * local one. When that does not decide it, only the general form is safe.
 */
export function writeCommandFor(args: string[], flags: { org?: string; drive?: string } = {}): string {
  const context = (["org", "drive"] as const).flatMap((name) => (flags[name] ? [`--${name}`, flags[name]] : []));
  const paths = args.filter((arg) => !arg.startsWith("-"));
  const local = paths.filter(isFile);
  if (paths.length !== 2 || local.length !== 1) return "agent-fs write <path> --file <local-file>";
  const remote = paths[0] === local[0] ? paths[1] : paths[0];
  const target = remote.endsWith("/") ? remote + basename(local[0]) : remote;
  return ["agent-fs", ...context, "write", target, "--file", local[0]].map(shellQuote).join(" ");
}

/** `upload` and `put` do not exist, but agents type them. Name the right command and write nothing. */
export function uploadCommand(program: Command) {
  return new Command("upload")
    .alias("put")
    .description("Not a command. Use: agent-fs write <path> --file <local-file>")
    .argument("[args...]")
    .allowUnknownOption()
    .helpOption(false)
    .action((args: string[]) => {
      console.error(
        `Error: there is no upload or put command, and nothing was written. Use:\n  ${writeCommandFor(args, program.opts())}`
      );
      process.exit(1);
    });
}
