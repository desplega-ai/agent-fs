import { stdio } from "../stdio.js";

const PARALLEL = 5;

/**
 * Load several paths, at most PARALLEL at a time, and print them in the order
 * they were given. A path that fails goes to stderr, the others still print,
 * and the process exits 1. With `json`, one array has a row for every path.
 *
 * A path starts only when the one PARALLEL before it was printed, so one slow
 * path cannot fill the memory with results that wait for it.
 */
export async function forEachPath<T extends object>(
  paths: string[],
  json: boolean | undefined,
  load: (path: string) => Promise<T>,
  print: (path: string, result: T) => void
): Promise<void> {
  type Outcome = { result: T } | { error: Error };
  const running: Promise<Outcome>[] = [];
  const rows: object[] = [];
  let started = 0;
  let failed = false;
  for (const path of paths) {
    while (running.length < PARALLEL && started < paths.length) {
      running.push(load(paths[started++]).then((result) => ({ result }), (error) => ({ error })));
    }
    const outcome = await running.shift()!;
    if ("error" in outcome) {
      failed = true;
      if (json) rows.push({ path, error: outcome.error.message });
      console.error(`Error: ${path}: ${outcome.error.message}`);
    } else {
      if (json) rows.push({ path, ...outcome.result });
      print(path, outcome.result);
    }
  }
  if (json) stdio.writeStdout(JSON.stringify(rows, null, 2));
  if (failed) process.exit(1);
}
