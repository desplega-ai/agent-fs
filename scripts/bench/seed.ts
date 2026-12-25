import { existsSync, mkdirSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "./daemon.js";
import { buildDataset, SIZES, type Size } from "./scenarios.js";

export function sh(cwd: string, ...cmd: string[]): string {
  const { success, stdout, stderr } = Bun.spawnSync(cmd, { cwd });
  if (!success) throw new Error(`${cmd.join(" ")} failed in ${cwd}:\n${stderr}`);
  return stdout.toString().trim();
}

/** Changes in packages/ that are not committed. */
export const uncommitted = (tree: string) => sh(tree, "git", "status", "--porcelain", "packages") + sh(tree, "git", "diff", "HEAD", "packages");

/** A home with the dataset in it, written by the code of `tree`. Kept in the temp folder for the next run, unless that code has `changes`. */
export async function seededHome({ tree, changes }: { tree: string; changes: string }, size: Size, work: string): Promise<string> {
  const key = Bun.hash(sh(tree, "git", "rev-parse", "HEAD:packages") + JSON.stringify(buildDataset(size))).toString(36);
  const cached = join(tmpdir(), "agent-fs-bench-seed", `${size}-${key}`);
  if (!changes && existsSync(cached)) return cached;
  console.error(`seeding ${SIZES[size]} files`);
  const home = join(work, "seed");
  const daemon = await Daemon.start(tree, home);
  await daemon.seed(buildDataset(size));
  await daemon.stop();
  // A second start builds the vector index of a big drive and saves it for every later one.
  await (await Daemon.start(tree, home)).stop();
  if (changes) return home;
  mkdirSync(join(cached, ".."), { recursive: true });
  // Two runs can finish seeding at once: the first one wins.
  if (!existsSync(cached)) renameSync(home, cached);
  return cached;
}
