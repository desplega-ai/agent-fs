import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { YAML } from "bun";

// Runs the build-fuse -> publish-fuse-subpackages handoff of npm-publish.yml:
// the real `run` scripts and artifact paths, a loopback registry, a dummy token.
// Only the binary comes from the build job. The package name, version, scripts
// and files come from the checkout.
//
// Differences from a release run:
// - upload-artifact and download-artifact are file copies with the same layout
//   and overwrite rules (download-artifact v4.1.8 writes over existing files).
// - `cross build` is replaced by a placeholder binary.
// - `--provenance` is dropped, because npm refuses it outside a CI provider.

type Step = {
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "working-directory"?: string;
};
type Job = {
  steps: Step[];
  env?: Record<string, string>;
  strategy?: { matrix: { include: Record<string, string>[] } };
};
type Manifest = Record<string, unknown> & { name: string; version: string };
type Published = { id: string; authed: boolean; binary: string; files: string[] };
// One simulated release: its own registry, so that the tests can run concurrently.
type Run = { registry: ReturnType<typeof Bun.serve>; published: Published[] };
type Ctx = { matrix?: Record<string, string>; outputs: Record<string, string> };

const REPO = join(import.meta.dir, "../../../..");
const jobs = (
  YAML.parse(readFileSync(join(REPO, ".github/workflows/npm-publish.yml"), "utf8")) as {
    jobs: Record<string, Job>;
  }
).jobs;
const TOKEN = "dummy-token-for-loopback-registry";
const TARGETS = jobs["build-fuse"]!.strategy!.matrix.include;
const TIMEOUT = 30_000;
const NPM = Bun.which("npm");

const readManifest = (root: string, dir: string) =>
  JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as Manifest;
const checkedIn = TARGETS.map((t) => readManifest(REPO, t.pkg_dir!));
const checkedInIds = checkedIn.map((m) => `${m.name}@${m.version}`).sort();

let root: string;
let shims: string;
const registries: Run["registry"][] = [];

beforeAll(() => {
  if (!NPM) throw new Error("npm is required");
  root = mkdtempSync(join(tmpdir(), "release-handoff-"));
  // The real npm, pinned to the loopback registry. `npm install -g` is a no-op.
  shims = join(root, "shims");
  mkdirSync(shims);
  writeFileSync(
    join(shims, "npm"),
    `#!/usr/bin/env bash
[ "$1" = install ] && exit 0
args=(); for a in "$@"; do [ "$a" = --provenance ] || args+=("$a"); done
exec "${NPM}" "\${args[@]}" --registry "$TEST_REGISTRY"
`,
  );
  writeFileSync(join(shims, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const f of ["npm", "sleep"]) chmodSync(join(shims, f), 0o755);
});

afterAll(() => {
  for (const r of registries) r.stop(true);
  if (root) rmSync(root, { recursive: true, force: true });
});

function newRun(): Run {
  const published: Published[] = [];
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "PUT") return Response.json({ error: "not_found" }, { status: 404 });
      const body = (await req.json()) as {
        name: string;
        versions: Record<string, unknown>;
        _attachments: Record<string, { data: string }>;
      };
      const tgz = join(mkdtempSync(join(root, "tgz-")), "p.tgz");
      writeFileSync(tgz, Buffer.from(Object.values(body._attachments)[0]!.data, "base64"));
      const tar = (...args: string[]) => Bun.spawnSync(["tar", ...args]).stdout.toString();
      published.push({
        id: `${body.name}@${Object.keys(body.versions)[0]}`,
        authed: req.headers.get("authorization") === `Bearer ${TOKEN}`,
        binary: tar("-xzOf", tgz, "package/bin/agent-fs-fuse"),
        files: tar("-tzf", tgz).trim().split("\n").sort(),
      });
      return Response.json({ ok: true }, { status: 201 });
    },
  });
  registries.push(registry);
  return { registry, published };
}

function newCheckout(): string {
  const dir = mkdtempSync(join(root, "checkout-"));
  for (const p of ["package.json", "packages/cli/package.json", ...TARGETS.map((t) => t.pkg_dir!)]) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    cpSync(join(REPO, p), join(dir, p), { recursive: true });
  }
  return dir;
}

// Unknown expressions throw, so a changed workflow cannot pass by accident.
function resolve(text: string, ctx: Ctx): string {
  return String(text).replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, expr: string) => {
    if (expr === "secrets.NPM_TOKEN") return TOKEN;
    if (expr === "needs.validate.outputs.release_sha") return "0".repeat(40);
    if (expr === "needs.validate.outputs.pkg_version") return checkedIn[0]!.version;
    if (expr === "needs.validate.outputs.release_tag") return `v${checkedIn[0]!.version}`;
    const value = expr.startsWith("matrix.") ? ctx.matrix?.[expr.slice(7)] : ctx.outputs[expr];
    if (value === undefined) throw new Error(`unhandled workflow expression: ${expr}`);
    return value;
  });
}

async function runStep(run: Run, step: Step, job: Job, cwd: string, ctx: Ctx) {
  const home = mkdtempSync(join(root, "home-"));
  // What actions/setup-node writes for registry-url.
  writeFileSync(
    join(home, ".npmrc"),
    `//${run.registry.url.host}/:_authToken=\${NODE_AUTH_TOKEN}\n`,
  );
  const output = join(home, "github-output");
  writeFileSync(output, "");
  const env: Record<string, string> = {
    PATH: `${shims}:${process.env.PATH}`,
    HOME: home,
    GITHUB_OUTPUT: output,
    TEST_REGISTRY: run.registry.url.href,
    npm_config_userconfig: join(home, ".npmrc"),
    npm_config_cache: join(home, "cache"),
    npm_config_update_notifier: "false",
    npm_config_fetch_retries: "0",
    // Any request that is not for loopback goes to a closed loopback port.
    npm_config_https_proxy: "http://127.0.0.1:9",
    npm_config_noproxy: "127.0.0.1",
  };
  for (const [k, v] of Object.entries({ ...job.env, ...step.env })) env[k] = resolve(v, ctx);
  const proc = Bun.spawn(["bash", "-e", "-c", resolve(step.run!, ctx)], {
    cwd: join(cwd, step["working-directory"] ?? "."),
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  for (const line of readFileSync(output, "utf8").split("\n")) {
    const eq = line.indexOf("=");
    if (step.id && eq > 0) ctx.outputs[`steps.${step.id}.outputs.${line.slice(0, eq)}`] = line.slice(eq + 1);
  }
  return { code, log: out + err };
}

// `change` edits the manifest in the build job's workspace right before the
// upload. The artifact gets that manifest too, whatever the upload path covers,
// so the publish job is checked on its own.
async function handoff(change?: (m: Manifest, target: string) => void) {
  const run = newRun();
  const artifacts: Record<string, string> = {};
  const build = jobs["build-fuse"]!;
  for (const matrix of TARGETS) {
    const cwd = newCheckout();
    const ctx: Ctx = { matrix, outputs: {} };
    const manifestPath = join(cwd, matrix.pkg_dir!, "package.json");
    const bin = join(cwd, "target", matrix.target!, "release/agent-fs-fuse");
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, `binary for ${matrix.target}`);
    for (const step of build.steps) {
      if (step.uses?.startsWith("actions/upload-artifact@")) {
        if (change) {
          const manifest = readManifest(cwd, matrix.pkg_dir!);
          change(manifest, matrix.target!);
          writeFileSync(manifestPath, JSON.stringify(manifest));
        }
        const path = resolve(step.with!.path!, ctx).trim();
        if (/[\n*!]/.test(path)) throw new Error(`unhandled upload path: ${path}`);
        const src = join(cwd, path);
        const dest = mkdtempSync(join(root, "artifact-"));
        // A single file is stored at the artifact root, a directory by its contents.
        if (statSync(src).isFile()) cpSync(src, join(dest, basename(src)));
        else cpSync(src, dest, { recursive: true });
        if (change) cpSync(manifestPath, join(dest, "package.json"));
        artifacts[resolve(step.with!.name!, ctx)] = dest;
      } else if (step.run && !step.run.includes("cross build")) {
        const r = await runStep(run, step, build, cwd, ctx);
        if (r.code !== 0) throw new Error(`build step failed: ${r.log}`);
      }
    }
  }

  const job = jobs["publish-fuse-subpackages"]!;
  const cwd = newCheckout();
  const ctx: Ctx = { outputs: {} };
  let log = "";
  for (const step of job.steps) {
    if (step.uses) {
      if (/^actions\/(checkout|setup-node)@/.test(step.uses)) continue;
      const from = step.uses.startsWith("actions/download-artifact@") && artifacts[step.with!.name!];
      if (!from) throw new Error(`unhandled publish step: ${step.uses}`);
      cpSync(from, join(cwd, step.with!.path ?? "."), { recursive: true, force: true });
      continue;
    }
    const r = await runStep(run, step, job, cwd, ctx);
    log += r.log;
    if (r.code !== 0) return { ok: false, log, published: run.published };
  }
  return { ok: true, log, published: run.published };
}

const ids = (published: Published[]) => published.map((p) => p.id).sort();
// Records only that a token was present, never its value.
const recordTo = (file: string) => `printf 'token=%s\\n' "\${NODE_AUTH_TOKEN:+present}" >> '${file}'`;

// CI always has npm. Skip on a machine that has only Bun.
describe.skipIf(!NPM && !process.env.CI)("release handoff of the FUSE sub-packages", () => {
  test.concurrent(
    "control: both packages are published with the built binary",
    async () => {
      const { ok, log, published } = await handoff();
      expect(ok, log).toBe(true);
      expect(ids(published)).toEqual(checkedInIds);
      expect(published.every((p) => p.authed)).toBe(true);
      expect(published.map((p) => p.binary).sort()).toEqual(
        TARGETS.map((t) => `binary for ${t.target}`).sort(),
      );
      for (const p of published) {
        expect(p.files.filter((f) => f !== "package/bin/.gitkeep")).toEqual([
          "package/README.md",
          "package/bin/agent-fs-fuse",
          "package/package.json",
        ]);
      }
    },
    TIMEOUT,
  );

  test.concurrent(
    "control: the harness sees a package script that npm publish runs",
    async () => {
      const cwd = newCheckout();
      const dir = TARGETS[0]!.pkg_dir!;
      const marker = join(root, "marker-control");
      const manifest = { ...readManifest(cwd, dir), scripts: { prepublishOnly: recordTo(marker) } };
      writeFileSync(join(cwd, dir, "package.json"), JSON.stringify(manifest));
      const step = { run: `cd ${dir} && npm publish`, env: { NODE_AUTH_TOKEN: TOKEN } };
      const r = await runStep(newRun(), step, { steps: [] }, cwd, { outputs: {} });
      expect(r.code, r.log).toBe(0);
      expect(readFileSync(marker, "utf8")).toBe("token=present\n");
    },
    TIMEOUT,
  );

  test.concurrent(
    "package scripts come from the checkout, not from the build artifact",
    async () => {
      const marker = (target: string) => join(root, `marker-${target}`);
      const { ok, log, published } = await handoff((m, target) => {
        m.scripts = { prepublishOnly: recordTo(marker(target)) };
      });
      const ran = TARGETS.map((t) => t.target!)
        .filter((t) => existsSync(marker(t)))
        .map((t) => `${t}: ${readFileSync(marker(t), "utf8").trim()}`);
      expect(ran).toEqual([]);
      expect(ok, log).toBe(true);
      expect(ids(published)).toEqual(checkedInIds);
    },
    TIMEOUT,
  );

  test.concurrent(
    "the package name comes from the checkout, not from the build artifact",
    async () => {
      const { ok, log, published } = await handoff((m, target) => {
        m.name = `fixture-main-${target}`;
      });
      expect(ok, log).toBe(true);
      expect(ids(published)).toEqual(checkedInIds);
    },
    TIMEOUT,
  );
});
