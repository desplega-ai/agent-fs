import { statSync } from "node:fs";
import { basename, join } from "node:path";
import { Command } from "commander";
import type { ApiClient } from "../api-client.js";
import { forEachPath } from "../lib/many-paths.js";

/**
 * The local file to write: `target` itself, or the remote file's name inside
 * `target` when that is an existing directory (as `cp` does).
 */
export function resolveDownloadTarget(remotePath: string, target: string): string {
  let isDirectory = false;
  try {
    isDirectory = statSync(target).isDirectory();
  } catch {
    // Not there yet: it is the file to create.
  }
  return isDirectory ? join(target, basename(remotePath)) : target;
}

/** The local file in `dir` for each remote path. Two paths with one file name would overwrite each other. */
function outputsIn(dir: string, paths: string[]): Map<string, string> {
  if (!dir) throw new Error("--to needs a local directory");
  const byName = new Map<string, string>();
  return new Map(
    paths.map((path) => {
      const name = basename(path);
      if (["", ".", ".."].includes(name)) throw new Error(`"${path}" is not a file path`);
      // Disks on macOS usually do not tell upper case from lower case.
      const key = process.platform === "linux" ? name : name.toLowerCase();
      const other = byName.get(key) ?? path;
      if (other !== path) throw new Error(`${other} and ${path} would both be written to ${join(dir, name)}`);
      byName.set(key, path);
      return [path, join(dir, name)];
    })
  );
}

export function downloadCommand(
  client: ApiClient,
  getOrgId: () => string | Promise<string>,
  getDriveId: (orgId?: string) => string | Promise<string>
) {
  const save = async (orgId: string, driveId: string, path: string, output: string) => {
    const { bytes, contentType, version, contentHash } = await client.getRaw(orgId, driveId, path);
    await Bun.write(output, bytes);
    return { path, output, size: bytes.byteLength, contentType, version, contentHash };
  };
  const print = (file: { output: string; size: number }) => console.log(`wrote ${file.output} (${file.size} bytes)`);

  const cmd = new Command("download")
    .description("Download raw file bytes to stdout or a local file")
    .argument("<path>", "agent-fs file path")
    .argument("[target]", "Local file or directory to write to (same as -o)")
    .option("-o, --output <file>", "Write to a local file or directory instead of stdout")
    .option("--to <dir>", "Write every given file into this local directory")
    .usage("[options] <path> [target]\n       agent-fs download --to <dir> <path...>")
    .allowExcessArguments() // for --to; without it the action refuses them
    .action(async (path: string, target: string | undefined, opts: { output?: string; to?: string }) => {
      try {
        const json = cmd.parent?.opts().json;
        const paths = cmd.args;
        if (opts.to !== undefined) {
          if (opts.output !== undefined) throw new Error("Give the local path once: with --to or with -o, not both");
          const outputs = outputsIn(opts.to, paths);
          const orgId = await getOrgId();
          const driveId = await getDriveId(orgId);
          // A path that is given twice is downloaded once.
          const files = new Map<string, ReturnType<typeof save>>();
          const load = (path: string) => {
            const file = files.get(path) ?? save(orgId, driveId, path, outputs.get(path)!);
            files.set(path, file);
            return file;
          };
          await forEachPath(paths, json, load, (_path, file) => {
            if (!json) print(file);
          });
          return;
        }
        if (paths.length > 2) {
          throw new Error("To download several files, name a local directory: agent-fs download --to <dir> <path...>");
        }
        if (target && opts.output) {
          throw new Error("Give the local path once: as the second argument or with -o, not both");
        }
        const requested = target ?? opts.output;
        const output = requested ? resolveDownloadTarget(path, requested) : undefined;
        const orgId = await getOrgId();
        const driveId = await getDriveId(orgId);

        if (output) {
          const file = await save(orgId, driveId, path, output);
          if (json) console.log(JSON.stringify(file, null, 2));
          else print(file);
          return;
        }

        const result = await client.getRaw(orgId, driveId, path);
        process.stdout.write(Buffer.from(result.bytes));
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });
  return cmd;
}
