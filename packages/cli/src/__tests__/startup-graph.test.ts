import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";

// Every command pays for what dist/cli.js imports statically, before it does
// anything. A static import of the core barrel (`@/core`) brings back the MCP,
// AWS, drizzle and AI SDKs: about 300 ms per call. Import a core leaf module
// (`@/core/config.js`), or `await import("@/core")` inside the action.
const builtCli = resolve(import.meta.dir, "../../dist/cli.js");

function staticImports(entry: string): { packages: string[]; bytes: number } {
  const packages = new Set<string>();
  const seen = new Set<string>();
  let bytes = 0;
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf-8").replace(/^#!.*/, "");
    bytes += source.length;
    for (const { kind, path } of new Bun.Transpiler({ loader: "js" }).scanImports(source)) {
      if (kind !== "import-statement") continue;
      if (path.startsWith(".")) walk(join(dirname(file), path));
      else if (!builtinModules.includes(path.replace(/^node:/, ""))) packages.add(path);
    }
  };
  walk(entry);
  return { packages: [...packages], bytes };
}

describe("CLI start-up graph", () => {
  test("dist/cli.js statically imports commander and nothing else", () => {
    if (!existsSync(builtCli)) throw new Error("dist/cli.js not found. Run `bun run build` first.");
    const { packages, bytes } = staticImports(builtCli);
    expect(packages).toEqual(["commander"]);
    // 250 KB today. The core chunk alone is 610 KB, so a jump past this is a leak.
    expect(bytes).toBeLessThan(400_000);
  });
});
