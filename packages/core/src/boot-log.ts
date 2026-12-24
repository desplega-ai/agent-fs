/** Runs one start-up step and logs how long it took, so a slow restart names its cause in the server log. */
export function bootStep<T>(name: string, run: () => T): T {
  const start = performance.now();
  const log = () => console.log(`boot: ${name} took ${Math.round(performance.now() - start)} ms`);
  const result = run();
  if (result instanceof Promise) return result.finally(log) as T;
  log();
  return result;
}
