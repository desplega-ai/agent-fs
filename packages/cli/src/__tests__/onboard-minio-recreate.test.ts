import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestConfigDir } from "@/core/test-utils.js";
import { MINIO_IMAGE, onboardCommand } from "../commands/onboard.js";

// Onboard against an agent-fs-minio container that already exists. The
// stand-in `docker` on PATH keeps container state (ports, env, volumes,
// running) in a JSON file, so the tests assert what is left after onboard,
// not which docker commands it chose. No Docker daemon is used.
const NAME = "agent-fs-minio";

// The `docker run` arguments of onboard before v0.18.28.
const earlierRun = (bind = "agent-fs-minio-data:/data") => [
  "run", "-d", "--name", NAME,
  "-p", "9000:9000", "-p", "9001:9001",
  "-v", bind,
  "-e", "MINIO_ROOT_USER=minioadmin",
  "-e", "MINIO_ROOT_PASSWORD=minioadmin",
  "minio/minio", "server", "/data", "--console-address", ":9001",
];

interface Container {
  Id: string;
  Name: string;
  Config: { Image: string; Env: string[] };
  HostConfig: { PortBindings: Record<string, { HostIp: string; HostPort: string }[]>; Binds: string[] };
  State: { Running: boolean };
}

// `docker run --rm` (the volume chown) fails while the `offline` file exists,
// and while a container is running on the volume it is about to change.
const fakeDocker = (stateFile: string, offlineFile: string) => `#!${process.execPath}
const fs = require("node:fs");
const stateFile = ${JSON.stringify(stateFile)};
const all = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf-8")) : {};
const save = () => fs.writeFileSync(stateFile, JSON.stringify(all));
const fail = (msg, code = 1) => { console.error("fake docker: " + msg); process.exit(code); };
const [cmd, ...args] = process.argv.slice(2);
const get = (n) => all[n] ?? fail("no such container: " + n);
const setRunning = (n, on) => { get(n).State = { Running: on }; save(); };

function render(c, format) {
  if (format === "{{range .Config.Env}}{{println .}}{{end}}") return c.Config.Env.join("\\n") + "\\n";
  const [, json, path] = format.match(/^{{(json )?\\.([\\w.]+)}}$/) ?? fail("unsupported format: " + format, 64);
  const value = path.split(".").reduce((v, k) => v?.[k], c);
  return json ? JSON.stringify(value) : String(value);
}

switch (cmd) {
  case "info": case "logs": case "exec": break;
  case "ps": for (const n of Object.keys(all)) console.log(n); break;
  case "inspect": console.log(render(get(args[1]), args[0].slice("--format=".length))); break;
  case "start": setRunning(args[0], true); break;
  case "stop": setRunning(args[0], false); break;
  case "rm":
    if (get(args[0]).State.Running) fail("container is running: " + args[0]);
    delete all[args[0]];
    save();
    break;
  case "run": {
    const c = { Id: "id-" + Math.random().toString(16).slice(2), Name: "", Config: { Image: "", Env: [] },
      HostConfig: { PortBindings: {}, Binds: [] }, State: { Running: true } };
    let i = 0, once = false;
    for (; args[i].startsWith("-"); i++) {
      const flag = args[i];
      if (flag === "-d") continue;
      if (flag === "--rm") { once = true; continue; }
      const v = args[++i];
      if (flag === "--name") c.Name = v;
      else if (flag === "-v") c.HostConfig.Binds.push(v);
      else if (flag === "-e") c.Config.Env.push(v.includes("=") ? v : v + "=" + (process.env[v] ?? ""));
      else if (flag === "-p") {
        const parts = v.split(":");
        const port = parts.pop(), host = parts.pop();
        c.HostConfig.PortBindings[port + "/tcp"] = [{ HostIp: parts.join(":"), HostPort: host }];
      } else if (!["--user", "--entrypoint"].includes(flag)) fail("unsupported run flag: " + flag, 64);
    }
    c.Config.Image = args[i];
    if (once) {
      if (fs.existsSync(${JSON.stringify(offlineFile)})) fail("cannot pull " + c.Config.Image, 125);
      if (Object.values(all).some((o) => o.State.Running)) fail("volume is in use");
      break;
    }
    if (all[c.Name]) fail("name already in use: " + c.Name, 125);
    all[c.Name] = c;
    save();
    break;
  }
  default: fail("unsupported command: " + cmd, 64);
}
`;

let testHome: string;
let cleanup: () => void;
let stateFile: string;
let offlineFile: string;
let savedPath: string | undefined;
let printed: string[];
let spies: { mockRestore(): void }[];

function container(): Container | undefined {
  return existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf-8"))[NAME] : undefined;
}

function docker(...args: string[]) {
  const { exitCode, stderr } = Bun.spawnSync([join(testHome, "fake-bin", "docker"), ...args]);
  if (exitCode !== 0) throw new Error(stderr.toString());
}

const hostIps = (c: Container) =>
  Object.values(c.HostConfig.PortBindings).flatMap((b) => b.map((x) => x.HostIp));
const envOf = (c: Container, name: string) =>
  c.Config.Env.find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1);

function readS3Config() {
  const file = join(testHome, "config.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")).s3 : undefined;
}

async function runOnboard() {
  await onboardCommand().parseAsync(["--yes", "--no-daemon"], { from: "user" });
}

// Onboard waits for MinIO's health endpoint; it answers only while the container runs.
let minioHealth: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  minioHealth = Bun.serve({
    hostname: "127.0.0.1",
    port: 9000,
    fetch: () => new Response(null, { status: container()?.State.Running ? 200 : 503 }),
  });
});
afterAll(() => minioHealth.stop(true));

beforeEach(() => {
  ({ dir: testHome, cleanup } = createTestConfigDir());
  stateFile = join(testHome, "docker-state.json");
  offlineFile = join(testHome, "docker-offline");
  const bin = join(testHome, "fake-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), fakeDocker(stateFile, offlineFile));
  chmodSync(join(bin, "docker"), 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  printed = [];
  const record = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
  spies = [
    spyOn(console, "log").mockImplementation(record),
    spyOn(console, "error").mockImplementation(record),
    spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit),
  ];
});

afterEach(() => {
  for (const s of spies) s.mockRestore();
  process.env.PATH = savedPath;
  cleanup();
});

test("a container from the current release is reused as is", async () => {
  await runOnboard();
  const created = container()!;
  expect(hostIps(created)).toEqual(["127.0.0.1", "127.0.0.1"]);
  docker("stop", NAME);

  await runOnboard();
  const after = container()!;
  expect(after.Id).toBe(created.Id);
  expect(after.State.Running).toBe(true);
  expect(readS3Config().secretAccessKey).toBe(envOf(created, "MINIO_ROOT_PASSWORD"));
}, 15000);

for (const state of ["stopped", "running"] as const) {
  test(`a ${state} container with the stock password is recreated on the same volume`, async () => {
    docker(...earlierRun());
    const earlier = container()!;
    expect(hostIps(earlier)).toEqual(["", ""]);
    if (state === "stopped") docker("stop", NAME);

    await runOnboard();
    const c = container()!;
    expect(c.Id).not.toBe(earlier.Id);
    expect(c.State.Running).toBe(true);
    expect(c.Config.Image).toBe(MINIO_IMAGE);
    expect(hostIps(c)).toEqual(["127.0.0.1", "127.0.0.1"]);
    expect(c.HostConfig.Binds).toEqual(["agent-fs-minio-data:/bitnami/minio/data"]);
    const password = envOf(c, "MINIO_ROOT_PASSWORD");
    expect(password).not.toBe("minioadmin");
    expect(readS3Config().secretAccessKey).toBe(password);
    expect(printed.join("\n")).toContain("agent-fs daemon stop && agent-fs daemon start");
  }, 15000);
}

test("a container with its files outside the data volume is left alone", async () => {
  docker(...earlierRun("/srv/minio:/data"));
  const earlier = container()!;

  await expect(runOnboard()).rejects.toThrow("exit 1");
  expect(container()).toEqual(earlier);
  expect(printed.join("\n")).toContain("not in the agent-fs-minio-data volume");
  expect(readS3Config()?.secretAccessKey).not.toBe("minioadmin");
}, 15000);

test("the earlier container is not removed when the new image cannot be pulled", async () => {
  docker(...earlierRun());
  const earlier = container()!;
  writeFileSync(offlineFile, "");

  await expect(runOnboard()).rejects.toThrow("exit 1");
  expect(container()!.Id).toBe(earlier.Id);
}, 15000);
