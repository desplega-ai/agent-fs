// NFSv3 server tests: RPC calls built by hand against an in-memory drive.
// The Linux end-to-end run (libnfs client against a real daemon) is in the PR.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { NfsRpcClient, PROG_NFS, buildRpcCall } from "../rpc-test-client.js";
import { NfsServer } from "../server.js";
import {
  ConflictError,
  FsError,
  NFS3ERR_ACCES,
  NFS3ERR_JUKEBOX,
  NFS3ERR_NOENT,
  Vfs,
  conflictCopyName,
  type DriveApi,
  type DriveEntry,
  type DriveReadResult,
} from "../vfs.js";
import { XdrReader, type XdrWriter } from "../xdr.js";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

class MemDrive implements DriveApi {
  files = new Map<string, Uint8Array>();
  versions = new Map<string, number>();
  mtimes = new Map<string, number>();
  calls: string[] = [];
  writes: Array<{ path: string; base: number; version?: number }> = [];
  /** When set, uploads wait on it, so a test can act while one is in flight. */
  gate?: Promise<void>;
  uploading?: () => void;
  /** When set, downloads wait on it, so a test can start several reads of one file. */
  readGate?: Promise<void>;
  failRemove = false;
  failMove = false;

  constructor(init: Record<string, string>) {
    for (const [p, c] of Object.entries(init)) {
      this.files.set(p, new TextEncoder().encode(c));
      this.versions.set(p, 1);
      this.mtimes.set(p, 1_700_000_000_000);
    }
  }

  /** Simulate an agent writing directly to the drive outside the mount. */
  agentWrite(p: string, content: string): number {
    const next = (this.versions.get(p) ?? 0) + 1;
    this.files.set(p, new TextEncoder().encode(content));
    this.versions.set(p, next);
    this.mtimes.set(p, (this.mtimes.get(p) ?? 1_700_000_000_000) + 1_000);
    return next;
  }

  /** Simulate an agent deleting a file directly on the drive (leaves a delete tombstone version). */
  agentDelete(p: string): number {
    const next = (this.versions.get(p) ?? 0) + 1;
    this.files.delete(p);
    this.versions.set(p, next);
    this.mtimes.delete(p);
    return next;
  }

  async list(dir: string): Promise<DriveEntry[]> {
    const prefix = dir === "/" ? "/" : `${dir}/`;
    const out = new Map<string, DriveEntry>();
    for (const [p, b] of this.files) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const [name, ...more] = rest.split("/");
      out.set(name, {
        name,
        type: more.length ? "directory" : "file",
        size: more.length ? 0 : b.length,
        mtimeMs: more.length ? 1_700_000_000_000 : (this.mtimes.get(p) ?? 1_700_000_000_000),
      });
    }
    return [...out.values()];
  }
  async read(p: string): Promise<DriveReadResult> {
    this.calls.push(`read ${p}`);
    await this.readGate;
    const b = this.files.get(p);
    if (!b) throw new FsError(NFS3ERR_NOENT, "not found");
    return { bytes: b, version: this.versions.get(p) ?? 1, contentHash: sha256(b) };
  }
  async write(p: string, bytes: Uint8Array, baseVersion: number): Promise<number> {
    this.calls.push(`write ${p} ${new TextDecoder().decode(bytes)}`);
    const record: { path: string; base: number; version?: number } = { path: p, base: baseVersion };
    this.writes.push(record);
    const copy = bytes.slice();
    if (this.gate) {
      this.uploading?.();
      await this.gate;
    }
    const current = this.versions.get(p) ?? 0;
    const isLive = this.files.has(p);
    const matches = baseVersion === current || (baseVersion === 0 && !isLive);
    if (!matches) {
      throw new ConflictError(`Expected version ${baseVersion} but file is at version ${current}`);
    }
    const next = current + 1;
    this.files.set(p, copy);
    this.versions.set(p, next);
    this.mtimes.set(p, (this.mtimes.get(p) ?? 1_700_000_000_000) + 1_000);
    record.version = next;
    return next;
  }
  async remove(p: string) {
    this.calls.push(`rm ${p}`);
    if (this.failRemove) throw new Error("offline");
    if (!this.files.has(p)) throw new FsError(NFS3ERR_NOENT, `File not found: ${p}`);
    this.files.delete(p);
    this.versions.set(p, (this.versions.get(p) ?? 0) + 1);
    this.mtimes.delete(p);
  }
  async move(from: string, to: string, expectedVersion?: number): Promise<number> {
    this.calls.push(`mv ${from} ${to}`);
    if (this.failMove) throw new Error("offline");
    const head = this.versions.get(from) ?? 0;
    if (expectedVersion !== undefined && expectedVersion !== head && !(expectedVersion === 0 && !this.files.has(from))) {
      throw new ConflictError(`Expected version ${expectedVersion} but file is at version ${head}`);
    }
    const body = this.files.get(from);
    if (!body) throw new FsError(NFS3ERR_NOENT, "not found");
    const next = (this.versions.get(to) ?? 0) + 1;
    this.files.set(to, body);
    this.versions.set(to, next);
    this.mtimes.set(to, (this.mtimes.get(to) ?? 1_700_000_000_000) + 1_000);
    this.files.delete(from);
    this.versions.set(from, (this.versions.get(from) ?? 0) + 1);
    this.mtimes.delete(from);
    return next;
  }
  async version(p: string): Promise<number> {
    this.calls.push(`version ${p}`);
    if (!this.files.has(p)) return 0;
    return this.versions.get(p) ?? 0;
  }
  text(p: string) {
    const b = this.files.get(p);
    return b ? new TextDecoder().decode(b) : undefined;
  }
}

const enc = (s: string) => new TextEncoder().encode(s);
const clients = new WeakMap<NfsServer, NfsRpcClient>();

function clientFor(server: NfsServer): NfsRpcClient {
  let c = clients.get(server);
  if (!c) {
    c = NfsRpcClient.inProcess(server);
    clients.set(server, c);
  }
  return c;
}

function rpc(server: NfsServer, prog: number, proc: number, args: (w: XdrWriter) => void = () => {}) {
  return clientFor(server).rpc(prog, proc, args);
}

function setup(
  init: Record<string, string>,
  flushIdleMs = 60_000,
  extra: { now?: () => Date; log?: (msg: string) => void; listTtlMs?: number } = {}
) {
  const drive = new MemDrive(init);
  const logs: string[] = [];
  const vfs = new Vfs(drive, {
    flushIdleMs,
    retryMs: 20,
    listTtlMs: extra.listTtlMs ?? 0,
    log: extra.log ?? ((m) => logs.push(m)),
    now: extra.now,
  });
  const server = new NfsServer(vfs, { log: () => {} });
  const client = clientFor(server);
  return { drive, vfs, server, client, logs };
}

const mnt = (server: NfsServer, path = "/") => clientFor(server).mnt(path);
const lookup = (server: NfsServer, dir: Uint8Array, name: string) => clientFor(server).lookup(dir, name);
const readAll = (server: NfsServer, fh: Uint8Array) => clientFor(server).readAll(fh);
const readAt = (server: NfsServer, fh: Uint8Array, offset: number, count: number) =>
  clientFor(server).readAt(fh, offset, count);
const write = (server: NfsServer, fh: Uint8Array, offset: number, data: string) =>
  clientFor(server).write(fh, offset, data);
const stableWrite = (server: NfsServer, fh: Uint8Array, data: string, stable: number) =>
  clientFor(server).stableWrite(fh, data, stable);

/** Hold every upload until release(); started resolves once one is in flight. */
function holdUploads(drive: MemDrive) {
  let release!: () => void;
  drive.gate = new Promise<void>((r) => (release = r));
  const started = new Promise<void>((r) => (drive.uploading = r));
  return {
    started,
    release: () => {
      drive.gate = undefined;
      release();
    },
  };
}

const commit = (server: NfsServer, fh: Uint8Array) => clientFor(server).commit(fh);
const create = (server: NfsServer, dir: Uint8Array, name: string, mode = 0) =>
  clientFor(server).create(dir, name, mode);
const readdirNames = (server: NfsServer, dir: Uint8Array) => clientFor(server).readdirNames(dir);

describe("NFSv3 server over an agent-fs drive", () => {
  test("mounts, lists and reads files", async () => {
    const { server } = setup({ "/notes/a.md": "# A", "/t.csv": "a,b\n1,2" });
    const root = await mnt(server);
    // The Spotlight opt-out marker is memory-only and always at the root.
    expect((await readdirNames(server, root)).sort()).toEqual([".metadata_never_index", "notes", "t.csv"]);
    const notes = (await lookup(server, root, "notes")).fh!;
    const a = (await lookup(server, notes, "a.md")).fh!;
    expect(await readAll(server, a)).toBe("# A");
    expect((await lookup(server, root, "missing.md")).status).toBe(2);
  });

  test("an entry the drive names '.' is hidden; the rest of the folder still lists", async () => {
    // A key stored with a "./" segment makes the ls op return an entry named ".".
    const { server } = setup({ "/./stray.md": "x", "/t.csv": "a,b" });
    const root = await mnt(server);
    expect((await readdirNames(server, root)).sort()).toEqual([".metadata_never_index", "t.csv"]);
    expect(await readAll(server, (await lookup(server, root, "t.csv")).fh!)).toBe("a,b");
  });

  test("a folder that holds only a hidden entry is not empty: rmdir refuses it", async () => {
    const { server, drive } = setup({ "/d/./stray.md": "x" });
    const root = await mnt(server);
    expect(await readdirNames(server, (await lookup(server, root, "d")).fh!)).toEqual([]);
    const r = await rpc(server, 100003, 13, (w) => w.opaque(root).string("d"));
    expect(r.u32()).toBe(66); // NFS3ERR_NOTEMPTY
    expect(drive.text("/d/./stray.md")).toBe("x");
  });

  test("parallel READs of one file share a single download (macOS reads ahead 16 at a time)", async () => {
    const { server, drive } = setup({ "/big.bin": "0123456789abcdef" });
    const fh = (await lookup(server, await mnt(server), "big.bin")).fh!;
    let release!: () => void;
    drive.readGate = new Promise<void>((r) => (release = r));
    const downloads = () => drive.calls.filter((c) => c === "read /big.bin");
    const reads = [0, 4, 8, 12].map((offset) => readAt(server, fh, offset, 4));
    // Not a timing wait: up to the gate a READ only awaits resolved promises, so one
    // macrotask turn brings all four there. Without sharing, four downloads wait here.
    await Bun.sleep(5);
    expect(downloads()).toHaveLength(1);
    release();
    expect(await Promise.all(reads)).toEqual(["0123", "4567", "89ab", "cdef"]);
    expect(downloads()).toHaveLength(1);
  });

  test("a file larger than the cache downloads once for a sequential read, and leaves when another file is read", async () => {
    const drive = new MemDrive({ "/big.bin": "0123456789", "/s.txt": "ab" });
    const server = new NfsServer(new Vfs(drive, { cacheBytes: 4, listTtlMs: 0, log: () => {} }), { log: () => {} });
    const root = await mnt(server);
    const big = (await lookup(server, root, "big.bin")).fh!;
    const small = (await lookup(server, root, "s.txt")).fh!;
    const downloads = () => drive.calls.filter((c) => c === "read /big.bin").length;
    expect([await readAt(server, big, 0, 4), await readAt(server, big, 4, 4), await readAt(server, big, 8, 4)]).toEqual(["0123", "4567", "89"]);
    expect(downloads()).toBe(1);
    // The cache stays bounded: the next file takes the place of the large one.
    expect(await readAt(server, small, 0, 4)).toBe("ab");
    expect(await readAt(server, big, 0, 4)).toBe("0123");
    expect(downloads()).toBe(2);
  });

  test("a folder shows the mount time, not 1970: the drive stores no time for it", async () => {
    const before = Date.now();
    const { vfs, drive } = setup({ "/notes/a.md": "# A" });
    const list = drive.list.bind(drive);
    drive.list = async (dir) => (await list(dir)).map((e) => (e.type === "directory" ? { ...e, mtimeMs: 0 } : e));
    expect((await vfs.attr("/")).mtimeMs).toBeGreaterThanOrEqual(before);
    expect((await vfs.attr("/notes")).mtimeMs).toBeGreaterThanOrEqual(before);
    expect((await vfs.attr("/notes/a.md")).mtimeMs).toBe(1_700_000_000_000);
  });

  test("MNT of a sub-folder roots the export there; a missing one is refused", async () => {
    const { server } = setup({ "/notes/a.md": "# A" });
    const notes = await mnt(server, "/notes");
    expect(await readdirNames(server, notes)).toEqual(["a.md"]);
    const r = await rpc(server, 100005, 1, (w) => w.string("/nope"));
    expect(r.u32()).toBe(2);
  });

  test("overwrite (truncate + write) uploads only on COMMIT, with the exact bytes", async () => {
    const { server, drive } = setup({ "/a.md": "old content that is long" });
    const root = await mnt(server);
    const fh = (await lookup(server, root, "a.md")).fh!;
    const sr = await rpc(server, 100003, 2, (w) =>
      w.opaque(fh).u32(0).u32(0).u32(0).u32(1).u64(0).u32(0).u32(0).u32(0)
    );
    expect(sr.u32()).toBe(0);
    await write(server, fh, 0, "new");
    await write(server, fh, 3, " text");
    expect(drive.text("/a.md")).toBe("old content that is long");
    expect(await readAll(server, fh)).toBe("new text");
    expect(await commit(server, fh)).toBe(0);
    expect(drive.text("/a.md")).toBe("new text");
    expect(drive.calls.filter((c) => c.startsWith("write"))).toEqual(["write /a.md new text"]);
  });

  test("a partial write keeps the rest of the file", async () => {
    const { server, drive } = setup({ "/a.md": "hello world" });
    const root = await mnt(server);
    const fh = (await lookup(server, root, "a.md")).fh!;
    await write(server, fh, 6, "WORLD");
    await commit(server, fh);
    expect(drive.text("/a.md")).toBe("hello WORLD");
  });

  test("a new file uploads after the idle timer without COMMIT", async () => {
    const { server, drive } = setup({}, 20);
    const root = await mnt(server);
    const { fh } = await create(server, root, "new.md");
    await write(server, fh!, 0, "draft");
    await Bun.sleep(80);
    expect(drive.text("/new.md")).toBe("draft");
  });

  test("GUARDED and EXCLUSIVE create refuse an existing file; UNCHECKED reuses it", async () => {
    const { server } = setup({ "/a.md": "x" });
    const root = await mnt(server);
    expect((await create(server, root, "a.md", 1)).status).toBe(17);
    expect((await create(server, root, "a.md", 2)).status).toBe(17);
    expect((await create(server, root, "a.md", 0)).status).toBe(0);
  });

  test("Finder metadata files stay in memory and never reach the drive", async () => {
    const { server, drive, vfs } = setup({ "/a.md": "x" }, 10);
    const root = await mnt(server);
    for (const name of [".DS_Store", "._a.md"]) {
      const { fh } = await create(server, root, name);
      await write(server, fh!, 0, "meta");
      expect(await commit(server, fh!)).toBe(0);
    }
    await Bun.sleep(40);
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
    expect((await readdirNames(server, root)).sort()).toEqual([".DS_Store", "._a.md", ".metadata_never_index", "a.md"]);
    expect(vfs.pending()).toEqual([]);
  });

  test(".Trashes is refused so Finder deletes instead of hiding files", async () => {
    const { server } = setup({});
    const root = await mnt(server);
    const r = await rpc(server, 100003, 9, (w) => w.opaque(root).string(".Trashes").u32(0).u32(0).u32(0).u32(0).u32(0).u32(0));
    expect(r.u32()).toBe(13);
  });

  test("rename moves on the drive and the old handle follows the file", async () => {
    const { server, drive } = setup({ "/a.md": "body" });
    const root = await mnt(server);
    const fh = (await lookup(server, root, "a.md")).fh!;
    const r = await rpc(server, 100003, 14, (w) => w.opaque(root).string("a.md").opaque(root).string("b.md"));
    expect(r.u32()).toBe(0);
    expect(drive.calls).toContain("mv /a.md /b.md");
    expect(await readAll(server, fh)).toBe("body");
    expect((await lookup(server, root, "a.md")).status).toBe(2);
  });

  test("rename of an unsaved buffer uploads it first (atomic-save pattern)", async () => {
    const { server, drive } = setup({ "/a.md": "v1" });
    const root = await mnt(server);
    const { fh } = await create(server, root, "a.md.tmp");
    await write(server, fh!, 0, "v2");
    const r = await rpc(server, 100003, 14, (w) => w.opaque(root).string("a.md.tmp").opaque(root).string("a.md"));
    expect(r.u32()).toBe(0);
    expect(drive.text("/a.md")).toBe("v2");
    expect(drive.files.has("/a.md.tmp")).toBe(false);
  });

  test("mkdir, write inside, then the folder exists on the drive", async () => {
    const { server, drive } = setup({});
    const root = await mnt(server);
    const r = await rpc(server, 100003, 9, (w) => w.opaque(root).string("docs").u32(0).u32(0).u32(0).u32(0).u32(0).u32(0));
    expect(r.u32()).toBe(0);
    r.bool();
    const docs = r.opaque();
    const { fh } = await create(server, docs, "x.md");
    await write(server, fh!, 0, "x");
    await commit(server, fh!);
    expect(drive.text("/docs/x.md")).toBe("x");
  });

  test("remove deletes on the drive", async () => {
    const { server, drive } = setup({ "/a.md": "x" });
    const root = await mnt(server);
    const r = await rpc(server, 100003, 12, (w) => w.opaque(root).string("a.md"));
    expect(r.u32()).toBe(0);
    expect(drive.files.has("/a.md")).toBe(false);
  });

  test("a handle from an earlier server run is STALE, never another file", async () => {
    const first = setup({ "/a.md": "x" });
    const fh = (await lookup(first.server, await mnt(first.server), "a.md")).fh!;
    const second = setup({ "/a.md": "x" });
    const r = await rpc(second.server, 100003, 1, (w) => w.opaque(fh));
    expect(r.u32()).toBe(70);
  });

  test("a failed upload fails COMMIT so the client reports the error", async () => {
    const { server, drive } = setup({ "/a.md": "x" });
    drive.write = async () => {
      throw new Error("permission denied");
    };
    const root = await mnt(server);
    const fh = (await lookup(server, root, "a.md")).fh!;
    await write(server, fh, 0, "y");
    expect(await commit(server, fh)).toBe(5);
  });

  test("a failed upload is retried in the background until it lands", async () => {
    const { server, drive } = setup({ "/a.md": "x" });
    const realWrite = drive.write.bind(drive);
    let failures = 2;
    drive.write = async (p, b, base) => {
      if (failures-- > 0) throw new Error("server unavailable");
      return realWrite(p, b, base);
    };
    const root = await mnt(server);
    const fh = (await lookup(server, root, "a.md")).fh!;
    await write(server, fh, 0, "y");
    expect(await commit(server, fh)).toBe(5);
    await Bun.sleep(120);
    expect(drive.text("/a.md")).toBe("y");
  });

  test("speaks record-marked RPC over TCP, including multi-fragment records", async () => {
    const { server } = setup({ "/a.md": "x" });
    const port = await server.listen(0);
    try {
      const record = buildRpcCall(1, PROG_NFS, 0);
      const reply = await new Promise<Buffer>((resolve, reject) => {
        const sock = connect(port, "127.0.0.1", () => {
          // Two fragments: the first without the last-fragment bit.
          const a = record.subarray(0, 8);
          const b = record.subarray(8);
          const h1 = Buffer.alloc(4);
          h1.writeUInt32BE(a.length);
          const h2 = Buffer.alloc(4);
          h2.writeUInt32BE((0x80000000 | b.length) >>> 0);
          sock.write(Buffer.concat([h1, a]));
          sock.write(Buffer.concat([h2, b]));
        });
        sock.once("data", (d: Buffer) => {
          sock.end();
          resolve(d);
        });
        sock.once("error", reject);
      });
      expect(reply.readUInt32BE(0) & 0x80000000).not.toBe(0);
      const r = new XdrReader(new Uint8Array(reply.subarray(4)));
      r.u32();
      expect(r.u32()).toBe(1);
      expect(r.u32()).toBe(0);
    } finally {
      await server.close();
    }
  });
});

describe("write durability and ordering against the drive", () => {
  test("DATA_SYNC and FILE_SYNC writes reply only after the upload lands; UNSTABLE stays buffered", async () => {
    const { server, drive } = setup({ "/a.md": "old" });
    const fh = (await lookup(server, await mnt(server), "a.md")).fh!;
    expect(await stableWrite(server, fh, "buf", 0)).toEqual({ status: 0, committed: 0 });
    expect(drive.text("/a.md")).toBe("old");

    for (const stable of [1, 2]) {
      const hold = holdUploads(drive);
      let settled = false;
      const reply = stableWrite(server, fh, `sy${stable}`, stable).finally(() => (settled = true));
      await hold.started;
      await Bun.sleep(10);
      expect(settled).toBe(false);
      hold.release();
      expect(await reply).toEqual({ status: 0, committed: 2 });
      expect(drive.text("/a.md")).toBe(`sy${stable}`);
    }
  });

  test("a FILE_SYNC write whose upload fails returns IO and keeps the bytes pending", async () => {
    const { server, drive, vfs } = setup({ "/a.md": "old" });
    const fh = (await lookup(server, await mnt(server), "a.md")).fh!;
    drive.write = async () => {
      throw new Error("permission denied");
    };
    expect((await stableWrite(server, fh, "new", 2)).status).toBe(5);
    expect(vfs.pending()).toEqual(["/a.md"]);
    expect(await readAll(server, fh)).toBe("new");
  });

  test("the upload at the end repeats what fails, and one refused file does not stop the others", async () => {
    const files = ["/refused.md", "/limited.md", "/offline.md", "/plain.md"];
    const { drive, vfs } = setup(Object.fromEntries(files.map((f) => [f, "old"])));
    for (const f of files) await vfs.write(f, 0, enc("new"));
    const write = drive.write.bind(drive);
    const tries: Record<string, number> = {};
    drive.write = async (path, bytes, base) => {
      const n = (tries[path] = (tries[path] ?? 0) + 1);
      if (path === "/refused.md") throw new FsError(NFS3ERR_ACCES);
      if (path === "/limited.md" && n < 4) throw new FsError(NFS3ERR_JUKEBOX);
      if (path === "/offline.md" && n < 3) throw new Error("offline");
      return write(path, bytes, base);
    };
    await vfs.flushAll();
    expect(tries).toMatchObject({ "/limited.md": 4, "/offline.md": 3, "/plain.md": 1 });
    expect(vfs.pending()).toEqual(["/refused.md"]);
  });

  test("a failed remove keeps the unsaved bytes", async () => {
    const { drive, vfs } = setup({ "/a.md": "old" });
    await vfs.write("/a.md", 0, enc("new"));
    drive.failRemove = true;
    await expect(vfs.remove("/", "a.md")).rejects.toThrow("offline");
    expect(new TextDecoder().decode((await vfs.read("/a.md", 0, 10)).data)).toBe("new");
    expect(vfs.pending()).toEqual(["/a.md"]);
  });

  test("a failed rename keeps the target's unsaved bytes", async () => {
    const { drive, vfs } = setup({ "/src.md": "source", "/dst.md": "old" });
    await vfs.write("/dst.md", 0, enc("NEW"));
    drive.failMove = true;
    await expect(vfs.rename("/", "src.md", "/", "dst.md")).rejects.toThrow("offline");
    expect(new TextDecoder().decode((await vfs.read("/dst.md", 0, 10)).data)).toBe("NEW");
    expect(vfs.pending()).toEqual(["/dst.md"]);
  });

  test("rename over a file whose upload is running: the renamed file wins", async () => {
    const { drive, vfs } = setup({ "/target.md": "old", "/temp.md": "replacement" });
    await vfs.write("/target.md", 0, enc("STALE"));
    const hold = holdUploads(drive);
    const upload = vfs.flush("/target.md");
    await hold.started;
    const rename = vfs.rename("/", "temp.md", "/", "target.md");
    await Bun.sleep(10);
    hold.release();
    await Promise.all([upload, rename]);
    expect(drive.text("/target.md")).toBe("replacement");
    expect(drive.files.has("/temp.md")).toBe(false);
    expect(vfs.pending()).toEqual([]);
  });

  test("remove of a file whose upload is running: it stays deleted", async () => {
    const { drive, vfs } = setup({ "/a.md": "old" });
    await vfs.write("/a.md", 0, enc("new"));
    const hold = holdUploads(drive);
    const upload = vfs.flush("/a.md");
    await hold.started;
    const remove = vfs.remove("/", "a.md");
    await Bun.sleep(10);
    hold.release();
    await Promise.all([upload, remove]);
    expect(drive.files.has("/a.md")).toBe(false);
    expect(vfs.pending()).toEqual([]);
  });

  test("a write still loading the old bytes when remove arrives cannot bring the file back", async () => {
    const { drive, vfs } = setup({ "/a.md": "old" });
    const realRead = drive.read.bind(drive);
    let reading!: () => void;
    let releaseRead!: () => void;
    const started = new Promise<void>((r) => (reading = r));
    const held = new Promise<void>((r) => (releaseRead = r));
    drive.read = async (p) => {
      const bytes = await realRead(p);
      reading();
      await held;
      return bytes;
    };
    const write = vfs.write("/a.md", 0, enc("new")).catch(() => {});
    await started;
    const remove = vfs.remove("/", "a.md");
    await Bun.sleep(10);
    releaseRead();
    await Promise.all([write, remove]);
    await vfs.flushAll();
    expect(drive.files.has("/a.md")).toBe(false);
    expect(vfs.pending()).toEqual([]);
  });

  test("renaming an unsaved folder moves its idle uploads to the new path", async () => {
    const { drive, vfs } = setup({}, 15);
    await vfs.mkdir("/", "folder");
    await vfs.create("/folder", "new.md", false);
    await vfs.write("/folder/new.md", 0, enc("new"));
    await vfs.rename("/", "folder", "/", "renamed");
    await Bun.sleep(80);
    expect(drive.text("/renamed/new.md")).toBe("new");
    expect(drive.files.has("/folder/new.md")).toBe(false);
    expect(vfs.pending()).toEqual([]);
  });

  test("a truncate waiting behind remove cannot bring the file back empty", async () => {
    const { drive, vfs } = setup({ "/a.md": "old" });
    const realRemove = drive.remove.bind(drive);
    let removing!: () => void;
    let releaseRemove!: () => void;
    const started = new Promise<void>((r) => (removing = r));
    const held = new Promise<void>((r) => (releaseRemove = r));
    drive.remove = async (p) => {
      removing();
      await held;
      return realRemove(p);
    };
    // Barrier: dirtyFor queues on the path lock before its first await, so once it is called the truncate waits behind remove.
    const spied = vfs as unknown as { dirtyFor: (path: string, mode: string) => Promise<unknown> };
    const realDirtyFor = spied.dirtyFor.bind(vfs);
    let queued!: () => void;
    const waiting = new Promise<void>((r) => (queued = r));
    spied.dirtyFor = (path, mode) => {
      const out = realDirtyFor(path, mode);
      if (mode === "truncate") queued();
      return out;
    };
    const remove = vfs.remove("/", "a.md");
    await started;
    const truncate = vfs.setSize("/a.md", 0).then(
      () => "ok",
      (e) => e.status,
    );
    await waiting;
    releaseRemove();
    await remove;
    expect(await truncate).toBe(70); // NFS3ERR_STALE
    await vfs.flushAll();
    expect(drive.files.has("/a.md")).toBe(false);
    expect(vfs.pending()).toEqual([]);
  });

  test("a file made while a folder rename checks the drive lands in the moved folder", async () => {
    const { drive, vfs } = setup({});
    await vfs.mkdir("/", "a");
    await vfs.mkdir("/a", "sub");
    const realList = drive.list.bind(drive);
    let listing!: () => void;
    let releaseList!: () => void;
    const started = new Promise<void>((r) => (listing = r));
    const held = new Promise<void>((r) => (releaseList = r));
    let hold = true;
    drive.list = async (p) => {
      if (p === "/a" && hold) {
        hold = false;
        listing();
        await held;
      }
      return realList(p);
    };
    const rename = vfs.rename("/", "a", "/", "b");
    await started;
    // Namespace changes run one at a time: the create waits for the rename, then follows its folder.
    const create = vfs.create("/a/sub", "child.md", false);
    releaseList();
    await rename;
    const { path } = await create;
    expect(path).toBe("/b/sub/child.md");
    await vfs.write(path, 0, enc("new"));
    await vfs.flushAll();
    expect(drive.text("/b/sub/child.md")).toBe("new");
    expect(drive.files.has("/a/sub/child.md")).toBe(false);
    expect(vfs.pending()).toEqual([]);
  });

  test("a create still checking its folder when the folder is renamed lands in the moved folder", async () => {
    const { drive, vfs } = setup({});
    await vfs.mkdir("/", "a");
    await vfs.mkdir("/a", "sub");
    const realList = drive.list.bind(drive);
    let listing!: () => void;
    let releaseList!: () => void;
    const started = new Promise<void>((r) => (listing = r));
    const held = new Promise<void>((r) => (releaseList = r));
    let subLists = 0;
    drive.list = async (p) => {
      // The second look at /a/sub is the one create makes while holding the file's lock.
      if (p === "/a/sub" && ++subLists === 2) {
        listing();
        await held;
      }
      return realList(p);
    };
    const create = vfs.create("/a/sub", "child.md", false).then(
      () => "ok",
      (e) => e.status,
    );
    await started;
    const rename = vfs.rename("/", "a", "/", "b");
    releaseList();
    expect(await create).toBe("ok");
    await rename;
    await vfs.flushAll();
    expect([...drive.files.keys()]).toEqual(["/b/sub/child.md"]);
    expect(vfs.pending()).toEqual([]);
  });

  test("a file renamed into a folder that is then renamed: the folder move waits and sees the stored file", async () => {
    const { drive, vfs } = setup({});
    await vfs.mkdir("/", "a");
    await vfs.mkdir("/a", "sub");
    await vfs.create("/", "f.md", false);
    await vfs.write("/f.md", 0, enc("mine"));
    const realList = drive.list.bind(drive);
    let listing!: () => void;
    let releaseList!: () => void;
    const started = new Promise<void>((r) => (listing = r));
    const held = new Promise<void>((r) => (releaseList = r));
    let hold = true;
    drive.list = async (p) => {
      if (p === "/a/sub" && hold) {
        hold = false;
        listing();
        await held;
      }
      return realList(p);
    };
    const move = vfs.rename("/", "f.md", "/a/sub", "f.md").then(
      () => "ok",
      (e) => e.status,
    );
    await started;
    const folder = vfs.rename("/", "a", "/", "b").then(
      () => "ok",
      (e) => e.status,
    );
    releaseList();
    expect(await move).toBe("ok");
    // Serial order: the folder now holds a stored file, and stored folders cannot move yet.
    expect(await folder).toBe(10004); // NFS3ERR_NOTSUPP
    await vfs.flushAll();
    expect([...drive.files.keys()]).toEqual(["/a/sub/f.md"]);
    expect(drive.text("/a/sub/f.md")).toBe("mine");
    expect(vfs.pending()).toEqual([]);
  });

  test("a stored file moving into a folder while the folder is renamed never lands outside what the folder shows", async () => {
    const { drive, vfs } = setup({ "/f.md": "mine" });
    await vfs.mkdir("/", "a");
    await vfs.mkdir("/a", "sub");
    const realMove = drive.move.bind(drive);
    let moving!: () => void;
    let releaseMove!: () => void;
    const started = new Promise<void>((r) => (moving = r));
    const held = new Promise<void>((r) => (releaseMove = r));
    drive.move = async (from, to) => {
      moving();
      await held;
      return realMove(from, to);
    };
    const move = vfs.rename("/", "f.md", "/a/sub", "f.md").then(
      () => "ok",
      (e) => e.status,
    );
    await started;
    const folder = vfs.rename("/", "a", "/", "b").then(
      () => "ok",
      (e) => e.status,
    );
    await Bun.sleep(10);
    releaseMove();
    expect(await move).toBe("ok");
    expect(await folder).toBe(10004); // NFS3ERR_NOTSUPP: /a now holds a stored file
    expect([...drive.files.keys()]).toEqual(["/a/sub/f.md"]);
    expect(drive.text("/a/sub/f.md")).toBe("mine");
    expect((await vfs.readdir("/a/sub")).map((e) => e.name)).toEqual(["f.md"]);
    expect(await vfs.lookup("/", "b").then(() => "found", (e) => e.status)).toBe(2); // NFS3ERR_NOENT
  });
});

describe("conflict-safe writes", () => {
  const fixedDate = () => new Date(2026, 11, 10, 14, 30, 22); // 2026-12-10 143022 local time

  test("save with no concurrent edit sends base version and stores the new version", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "v2");
    expect(await client.commit(fh)).toBe(0);

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "v3");
    expect(await client.commit(fh)).toBe(0);

    expect(drive.writes).toEqual([
      { path: "/a.md", base: 1, version: 2 },
      { path: "/a.md", base: 2, version: 3 },
    ]);
    expect(drive.text("/a.md")).toBe("v3");
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
  });

  test("agent edit between read and COMMIT creates a conflict copy and keeps agent bytes", async () => {
    const { drive, client, logs } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");

    drive.agentWrite("/a.md", "agent edit");

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac edit");
    expect(await client.commit(fh)).toBe(0);

    expect(drive.text("/a.md")).toBe("agent edit");
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
    expect(logs.some((l) => l.includes("/a.md") && l.includes("a (conflict 2026-12-10 143022).md"))).toBe(true);
    // The name shows the drive version. The open handle followed its bytes to the copy.
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("agent edit");
    expect(await client.readAll(fh)).toBe("mac edit");
    expect((await client.readdirNames(root)).sort()).toEqual([
      ".metadata_never_index",
      "a (conflict 2026-12-10 143022).md",
      "a.md",
    ]);
  });

  test("agent edit between read and idle-timer flush creates a conflict copy and keeps agent bytes", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 20, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");

    drive.agentWrite("/a.md", "agent edit");

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac idle edit");
    await Bun.sleep(80);

    expect(drive.text("/a.md")).toBe("agent edit");
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac idle edit");
    expect(vfs.pending()).toEqual([]);
  });

  test("second save by name after a conflict, with no read between, creates a second conflict copy", async () => {
    let sec = 22;
    const clock = () => new Date(2026, 11, 10, 14, 30, sec);
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: clock });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    drive.agentWrite("/a.md", "agent edit");
    // A shell opens the file by name for each save: "echo ... > a.md".
    const saveByName = async (text: string) => {
      const fh = (await client.lookup(root, "a.md")).fh!;
      expect(await client.setattrSize(fh, 0)).toBe(0);
      await client.write(fh, 0, text);
      expect(await client.commit(fh)).toBe(0);
    };

    await saveByName("mac 1");
    sec = 25;
    await saveByName("mac 2"); // base stays 1 -> conflict copy 2

    // A write with no truncate and still no read: the v1 bytes left the cache at the first
    // conflict, so the buffer starts from the head bytes (decided: a hybrid copy, not an error).
    sec = 28;
    const fh = (await client.lookup(root, "a.md")).fh!;
    await client.write(fh, 0, "mac 3 longer");
    expect(await client.commit(fh)).toBe(0);

    expect(drive.text("/a.md")).toBe("agent edit");
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac 1");
    expect(drive.text("/a (conflict 2026-12-10 143025).md")).toBe("mac 2");
    expect(drive.text("/a (conflict 2026-12-10 143028).md")).toBe("mac 3 longer");
  });

  test("the open handle follows its conflict copy: FILE_SYNC chunks after a conflict land in one copy", async () => {
    const { drive, client } = setup({ "/a.md": "aaaa" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("aaaa");
    drive.agentWrite("/a.md", "bbbb");

    expect(await client.setattrSize(fh, 0)).toBe(0);
    const first = await client.rpc(PROG_NFS, 7, (w) => w.opaque(fh).u64(0).u32(2).u32(2).opaque(enc("12")));
    expect(first.u32()).toBe(0);
    const second = await client.rpc(PROG_NFS, 7, (w) => w.opaque(fh).u64(2).u32(2).u32(2).opaque(enc("34")));
    expect(second.u32()).toBe(0);

    expect(drive.text("/a.md")).toBe("bbbb");
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("1234");
    expect([...drive.files.keys()].sort()).toEqual(["/a (conflict 2026-12-10 143022).md", "/a.md"]);
  });

  /** size and fileid of a fattr3 */
  function readSizeAndId(r: XdrReader): { size: number; id: number } {
    r.u32(); r.u32(); r.u32(); r.u32(); r.u32(); // type, mode, nlink, uid, gid
    const size = Number(r.u64());
    r.u64(); r.u32(); r.u32(); r.u64(); // used, rdev, fsid
    return { size, id: Number(r.u64()) };
  }
  const fileSync = (client: NfsRpcClient, fh: Uint8Array, offset: number, text: string) =>
    client.rpc(PROG_NFS, 7, (w) => w.opaque(fh).u64(offset).u32(text.length).u32(2).opaque(enc(text)));

  test("overlapping FILE_SYNC writes during the conflict upload both land in the copy before they reply", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "aaaa" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("aaaa");
    drive.agentWrite("/a.md", "bbbb");
    expect(await client.setattrSize(fh, 0)).toBe(0);
    // The second WRITE reaches the buffer of /a.md while the copy uploads, then waits for its flush.
    const realVfsWrite = vfs.write.bind(vfs);
    let landed!: () => void;
    const secondLanded = new Promise<void>((r) => (landed = r));
    vfs.write = async (p, offset, data) => {
      const attr = await realVfsWrite(p, offset, data);
      if (offset === 2) landed();
      return attr;
    };
    const realWrite = drive.write.bind(drive);
    let second: Promise<XdrReader> | undefined;
    drive.write = async (p, bytes, base) => {
      if (p.includes("(conflict") && !second) {
        second = fileSync(client, fh, 2, "34");
        await secondLanded;
      }
      return realWrite(p, bytes, base);
    };

    expect((await fileSync(client, fh, 0, "12")).u32()).toBe(0);
    expect((await second!).u32()).toBe(0);
    // Both replied FILE_SYNC: both must be on the drive now, in one copy.
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("1234");
    expect(drive.text("/a.md")).toBe("bbbb");
  });

  test("a FILE_SYNC write that ends as a conflict copy replies with the attributes of the copy", async () => {
    const { drive, client } = setup({ "/a.md": "aaaaaa" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("aaaaaa");
    drive.agentWrite("/a.md", "bbbbbb");
    expect(await client.setattrSize(fh, 0)).toBe(0);

    const reply = await fileSync(client, fh, 0, "12");
    expect(reply.u32()).toBe(0);
    reply.bool(); // pre_op_attr: none
    expect(reply.bool()).toBe(true);
    const written = readSizeAndId(reply);
    const getattr = await client.rpc(PROG_NFS, 1, (w) => w.opaque(fh));
    expect(getattr.u32()).toBe(0);
    expect(written).toEqual(readSizeAndId(getattr));
    expect(written.size).toBe(2);
  });

  test("a create at the conflict copy name during the upload waits, finds the copy, and later chunks still land in the copy", async () => {
    const COPY = "a (conflict 2026-12-10 143022).md";
    const { drive, client } = setup({ "/a.md": "aaaa" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("aaaa");
    drive.agentWrite("/a.md", "bbbb");
    expect(await client.setattrSize(fh, 0)).toBe(0);
    const realWrite = drive.write.bind(drive);
    let made: Promise<{ status: number; fh: Uint8Array | null }> | undefined;
    drive.write = async (p, bytes, base) => {
      if (p === `/${COPY}` && !made) {
        made = client.create(root, COPY, 1); // GUARDED, while the name is still free on the drive
        await Bun.sleep(5);
      }
      return realWrite(p, bytes, base);
    };

    expect((await fileSync(client, fh, 0, "12")).u32()).toBe(0);
    expect((await made!).status).toBe(17); // it waited for the copy, then found it
    expect((await fileSync(client, fh, 2, "34")).u32()).toBe(0);

    expect(drive.text(`/${COPY}`)).toBe("1234");
    expect(drive.text("/a.md")).toBe("bbbb");
    expect([...drive.files.keys()].sort()).toEqual([`/${COPY}`, "/a.md"]);
  });

  test("a folder at the conflict copy name is skipped, and the handle reads its copy", async () => {
    const COPY = "a (conflict 2026-12-10 143022).md";
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    expect((await client.mkdir(root, COPY)).status).toBe(0); // an empty folder, in memory only
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentWrite("/a.md", "agent edit");
    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac edit");
    expect(await client.commit(fh)).toBe(0);

    expect(drive.text("/a (conflict 2026-12-10 143022) 2.md")).toBe("mac edit");
    expect(drive.files.has(`/${COPY}`)).toBe(false);
    expect(await client.readAll(fh)).toBe("mac edit");
  });

  test("a rename that ends as a conflict copy skips a folder at the copy name, and the moved handle reads its bytes", async () => {
    const COPY = "a (conflict 2026-12-10 143022).md";
    const { drive, client } = setup({ "/a.md": "v1", "/draft.md": "draft" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    expect((await client.mkdir(root, COPY)).status).toBe(0); // an empty folder, in memory only
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    const draft = (await client.lookup(root, "draft.md")).fh!;
    drive.agentWrite("/a.md", "agent edit");

    expect(await client.rename(root, "draft.md", root, "a.md")).toBe(0);

    expect(drive.text("/a.md")).toBe("agent edit");
    expect(drive.text("/a (conflict 2026-12-10 143022) 2.md")).toBe("draft");
    expect(await client.readAll(draft)).toBe("draft");
  });

  test("a handle of a deleted file at the conflict copy name does not write into the new copy", async () => {
    const COPY = "a (conflict 2026-12-10 143022).md";
    const { drive, client } = setup({ "/a.md": "v1", [`/${COPY}`]: "old copy" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const old = (await client.lookup(root, COPY)).fh!;
    expect(await client.readAll(old)).toBe("old copy");
    drive.agentDelete(`/${COPY}`);
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentWrite("/a.md", "agent edit");
    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac edit");
    expect(await client.commit(fh)).toBe(0);
    expect(drive.text(`/${COPY}`)).toBe("mac edit");

    expect((await client.stableWrite(old, "stale", 2)).status).toBe(70);
    expect(drive.text(`/${COPY}`)).toBe("mac edit");
  });

  test("new file uploads create-only and conflicts if a file appeared on the drive meanwhile", async () => {
    const { drive, client } = setup({}, 60_000, { now: fixedDate });
    const root = await client.mnt();

    // Clean new file -> create-only (base 0).
    const clean = await client.create(root, "new.md");
    await client.write(clean.fh!, 0, "fresh");
    expect(await client.commit(clean.fh!)).toBe(0);
    expect(drive.writes[0]).toEqual({ path: "/new.md", base: 0, version: 1 });
    expect(drive.text("/new.md")).toBe("fresh");

    // Race: agent creates /race.md before Mac COMMITs -> 409 -> conflict copy.
    const raced = await client.create(root, "race.md");
    await client.write(raced.fh!, 0, "mac new");
    drive.agentWrite("/race.md", "agent new");
    expect(await client.commit(raced.fh!)).toBe(0);

    expect(drive.text("/race.md")).toBe("agent new");
    expect(drive.text("/race (conflict 2026-12-10 143022).md")).toBe("mac new");
  });

  test("truncate plus write with no base uses the stat version, and with a base keeps the base", async () => {
    // Part 1: no base yet -> stat (version) supplies the base.
    const first = setup({ "/a.md": "v1" });
    first.drive.agentWrite("/a.md", "v2");
    first.drive.agentWrite("/a.md", "v3"); // head is now v3, Mac has never read /a.md
    const root1 = await first.client.mnt();
    const fh1 = (await first.client.lookup(root1, "a.md")).fh!;
    expect(await first.client.setattrSize(fh1, 0)).toBe(0);
    await first.client.write(fh1, 0, "mac overwrite");
    expect(await first.client.commit(fh1)).toBe(0);
    expect(first.drive.calls).toContain("version /a.md");
    expect(first.drive.writes).toEqual([{ path: "/a.md", base: 3, version: 4 }]);
    expect(first.drive.text("/a.md")).toBe("mac overwrite");

    // Part 2: already has a base -> truncate keeps the base (does not call stat) and catches concurrent edit.
    const second = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root2 = await second.client.mnt();
    const fh2 = (await second.client.lookup(root2, "a.md")).fh!;
    expect(await second.client.readAll(fh2)).toBe("v1");
    second.drive.agentWrite("/a.md", "agent v2");
    expect(await second.client.setattrSize(fh2, 0)).toBe(0);
    await second.client.write(fh2, 0, "mac edit");
    expect(await second.client.commit(fh2)).toBe(0);
    expect(second.drive.calls).not.toContain("version /a.md");
    expect(second.drive.writes[0]).toEqual({ path: "/a.md", base: 1 });
    expect(second.drive.text("/a.md")).toBe("agent v2");
    expect(second.drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
  });

  test("atomic save through memory-only temp file replaces unchanged target and conflicts on changed target", async () => {
    // Unchanged target: rekey takes target base, putRaw replaces cleanly with no conflict copy.
    const clean = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root1 = await clean.client.mnt();
    const fh1 = (await clean.client.lookup(root1, "a.md")).fh!;
    expect(await clean.client.readAll(fh1)).toBe("v1");

    const tmpDir1 = (await clean.client.mkdir(root1, ".TemporaryItems")).fh!;
    const tmp1 = (await clean.client.create(tmpDir1, "save.tmp")).fh!;
    await clean.client.write(tmp1, 0, "atomic v2");
    expect(await clean.client.rename(tmpDir1, "save.tmp", root1, "a.md")).toBe(0);
    expect(await clean.client.commit(tmp1)).toBe(0);

    expect(clean.drive.calls.filter((c) => c.startsWith("mv"))).toEqual([]);
    expect(clean.drive.writes).toEqual([{ path: "/a.md", base: 1, version: 2 }]);
    expect(clean.drive.text("/a.md")).toBe("atomic v2");
    expect([...clean.drive.files.keys()]).toEqual(["/a.md"]);

    // Changed target: agent edits between read and atomic save -> conflict copy, agent bytes stay.
    const conflict = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root2 = await conflict.client.mnt();
    const fh2 = (await conflict.client.lookup(root2, "a.md")).fh!;
    expect(await conflict.client.readAll(fh2)).toBe("v1");

    conflict.drive.agentWrite("/a.md", "agent edit");

    const tmpDir2 = (await conflict.client.mkdir(root2, ".TemporaryItems")).fh!;
    const tmp2 = (await conflict.client.create(tmpDir2, "save.tmp")).fh!;
    await conflict.client.write(tmp2, 0, "mac atomic");
    expect(await conflict.client.rename(tmpDir2, "save.tmp", root2, "a.md")).toBe(0);
    expect(await conflict.client.commit(tmp2)).toBe(0);

    expect(conflict.drive.text("/a.md")).toBe("agent edit");
    expect(conflict.drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac atomic");

    // Target with no prior base: rekey reads target version through stat before uploading.
    const noBase = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    noBase.drive.agentWrite("/a.md", "v2");
    noBase.drive.agentWrite("/a.md", "v3");
    const root3 = await noBase.client.mnt();
    const tmpDir3 = (await noBase.client.mkdir(root3, ".TemporaryItems")).fh!;
    const tmp3 = (await noBase.client.create(tmpDir3, "save.tmp")).fh!;
    await noBase.client.write(tmp3, 0, "atomic no prior read");
    expect(await noBase.client.rename(tmpDir3, "save.tmp", root3, "a.md")).toBe(0);
    expect(await noBase.client.commit(tmp3)).toBe(0);

    expect(noBase.drive.calls).toContain("version /a.md");
    expect(noBase.drive.writes).toEqual([{ path: "/a.md", base: 3, version: 4 }]);
    expect(noBase.drive.text("/a.md")).toBe("atomic no prior read");
  });

  test("atomic save through stored temp file (api.move) handles unchanged and changed targets and updates base to mv version", async () => {
    // Unchanged target: mv replaces it, and next save sends the exact version mv returned.
    const clean = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const realMove = clean.drive.move.bind(clean.drive);
    clean.drive.move = async (from, to) => {
      await realMove(from, to);
      // Jump the target version to prove Vfs stores the version mv returned (not base + 1).
      clean.drive.versions.set(to, 7);
      return 7;
    };
    const root1 = await clean.client.mnt();
    const fh1 = (await clean.client.lookup(root1, "a.md")).fh!;
    expect(await clean.client.readAll(fh1)).toBe("v1");

    const tmp1 = (await clean.client.create(root1, "a.md.tmp")).fh!;
    await clean.client.write(tmp1, 0, "atomic v2");
    expect(await clean.client.commit(tmp1)).toBe(0);
    expect(await clean.client.rename(root1, "a.md.tmp", root1, "a.md")).toBe(0);

    expect(clean.drive.text("/a.md")).toBe("atomic v2");
    expect(clean.drive.files.has("/a.md.tmp")).toBe(false);
    expect([...clean.drive.files.keys()]).toEqual(["/a.md"]);

    // Next save of /a.md (without reading) must send base 7 (returned by mv).
    expect(await clean.client.setattrSize(tmp1, 0)).toBe(0);
    await clean.client.write(tmp1, 0, "after mv");
    expect(await clean.client.commit(tmp1)).toBe(0);
    expect(clean.drive.writes.at(-1)).toEqual({ path: "/a.md", base: 7, version: 8 });
    expect(clean.drive.text("/a.md")).toBe("after mv");

    // Changed target: mv goes to conflict copy instead of overwriting /a.md.
    const conflict = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root2 = await conflict.client.mnt();
    const fh2 = (await conflict.client.lookup(root2, "a.md")).fh!;
    expect(await conflict.client.readAll(fh2)).toBe("v1");

    conflict.drive.agentWrite("/a.md", "agent edit");

    const tmp2 = (await conflict.client.create(root2, "a.md.tmp")).fh!;
    await conflict.client.write(tmp2, 0, "mac atomic");
    expect(await conflict.client.commit(tmp2)).toBe(0);
    expect(await conflict.client.rename(root2, "a.md.tmp", root2, "a.md")).toBe(0);

    expect(conflict.drive.text("/a.md")).toBe("agent edit");
    expect(conflict.drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac atomic");
    expect(conflict.drive.files.has("/a.md.tmp")).toBe(false);
    // Existing handle for /a.md stays valid and reads the drive's agent version.
    expect(await conflict.client.readAll(fh2)).toBe("agent edit");
  });

  test("a 409 whose head content hash equals the Mac bytes is not a conflict", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");

    // First upload lands on the server (bumping to v2), then times out before the client sees the reply.
    const realWrite = drive.write.bind(drive);
    let timedOutOnce = false;
    drive.write = async (p, bytes, base) => {
      if (!timedOutOnce && p === "/a.md") {
        timedOutOnce = true;
        await realWrite(p, bytes, base);
        throw new Error("timeout");
      }
      return realWrite(p, bytes, base);
    };

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "same bytes");
    expect(await client.commit(fh)).toBe(5); // first attempt timed out

    // Retry sends base 1 -> server returns 409 because v2 already has "same bytes" -> head hash matches -> no conflict.
    expect(await client.commit(fh)).toBe(0);
    expect(vfs.pending()).toEqual([]);
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
    expect(drive.text("/a.md")).toBe("same bytes");

    // Base moved to v2, so the next edit succeeds cleanly with If-Match: 2.
    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "v3");
    expect(await client.commit(fh)).toBe(0);
    expect(drive.writes.at(-1)).toEqual({ path: "/a.md", base: 2, version: 3 });
    expect(drive.text("/a.md")).toBe("v3");
  });

  test("agent delete before save gives a conflict copy", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac edit");
    drive.agentDelete("/a.md");

    expect(await client.commit(fh)).toBe(0);
    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
    expect(vfs.pending()).toEqual([]);
  });

  test("conflict copy name appends numeric suffix on collision and shortens stems above 255 bytes", async () => {
    const { drive, client } = setup(
      {
        "/a.md": "v1",
        "/a (conflict 2026-12-10 143022).md": "existing 1",
        "/a (conflict 2026-12-10 143022) 2.md": "existing 2",
      },
      60_000,
      { now: fixedDate }
    );
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentWrite("/a.md", "agent edit");

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac 3");
    expect(await client.commit(fh)).toBe(0);

    expect(drive.text("/a (conflict 2026-12-10 143022) 3.md")).toBe("mac 3");

    // Names above 255 UTF-8 bytes shorten the stem while preserving the tag and extension.
    const longName = `${"x".repeat(245)}.md`;
    const shortened = conflictCopyName(longName, "2026-12-10 143022", 1);
    expect(new TextEncoder().encode(shortened).length).toBeLessThanOrEqual(255);
    expect(shortened.endsWith(" (conflict 2026-12-10 143022).md")).toBe(true);

    const emojiName = `${"é".repeat(120)}.txt`; // 240 UTF-8 bytes
    const shortenedEmoji = conflictCopyName(emojiName, "2026-12-10 143022", 2);
    expect(new TextEncoder().encode(shortenedEmoji).length).toBeLessThanOrEqual(255);
    expect(shortenedEmoji.endsWith(" (conflict 2026-12-10 143022) 2.txt")).toBe(true);
  });

  test("failed conflict copy upload keeps the dirty buffer and retries", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentWrite("/a.md", "agent edit");

    const realWrite = drive.write.bind(drive);
    let failCopyOnce = true;
    drive.write = async (p, bytes, base) => {
      if (p.includes("(conflict") && failCopyOnce) {
        failCopyOnce = false;
        throw new Error("storage offline");
      }
      return realWrite(p, bytes, base);
    };

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac edit");
    expect(await client.commit(fh)).toBe(5); // NFS3ERR_IO: copy failed

    // Buffer must stay until the copy lands.
    expect(vfs.pending()).toEqual(["/a.md"]);
    expect(await client.readAll(fh)).toBe("mac edit");
    expect(drive.files.has("/a (conflict 2026-12-10 143022).md")).toBe(false);

    // Retry timer fires (retryMs = 20) and finishes the copy upload.
    await Bun.sleep(80);
    expect(drive.text("/a.md")).toBe("agent edit");
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
    expect(vfs.pending()).toEqual([]);
  });

  test("a 409 whose head has no content hash compares the head bytes", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    const realRead = drive.read.bind(drive);
    drive.read = async (p) => ({ ...(await realRead(p)), contentHash: null });
    const realWrite = drive.write.bind(drive);
    let timedOutOnce = false;
    drive.write = async (p, bytes, base) => {
      if (timedOutOnce) return realWrite(p, bytes, base);
      timedOutOnce = true;
      await realWrite(p, bytes, base);
      throw new Error("timeout");
    };

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "same bytes");
    expect(await client.commit(fh)).toBe(5);
    expect(await client.commit(fh)).toBe(0);

    expect(vfs.pending()).toEqual([]);
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
  });

  test("rename of a file whose unsaved edit conflicts fails and leaves the drive file in place", async () => {
    const { drive, client } = setup({ "/old.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "old.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentWrite("/old.md", "agent edit");

    await client.write(fh, 0, "mac edit");
    expect(await client.rename(root, "old.md", root, "new.md")).toBe(5);

    expect(drive.calls.filter((c) => c.startsWith("mv"))).toEqual([]);
    expect(drive.text("/old.md")).toBe("agent edit");
    expect(drive.files.has("/new.md")).toBe(false);
    expect(drive.text("/old (conflict 2026-12-10 143022).md")).toBe("mac edit");
  });

  test("rename to a name that an agent made meanwhile gives a conflict copy", async () => {
    const { drive, client, logs } = setup({ "/draft.md": "mac draft" }, 60_000, { now: fixedDate, listTtlMs: 60_000 });
    const root = await client.mnt();
    expect((await client.lookup(root, "report.md")).status).toBe(2); // the Mac sees no report.md
    drive.agentWrite("/report.md", "agent report");

    expect(await client.rename(root, "draft.md", root, "report.md")).toBe(0);

    expect(logs.some((l) => l.includes("conflict on /report.md") && l.includes("moved /draft.md"))).toBe(true);
    expect(drive.text("/report.md")).toBe("agent report");
    expect(drive.text("/report (conflict 2026-12-10 143022).md")).toBe("mac draft");
    expect(drive.files.has("/draft.md")).toBe(false);
  });

  test("a truncate still truncates when the listing shows the file as empty", async () => {
    const { drive, client } = setup({ "/empty.md": "" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "empty.md")).fh!;
    drive.agentWrite("/empty.md", "agent data"); // the listing still says 0 bytes

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "hi");
    expect(await client.commit(fh)).toBe(0);

    // The Mac never read the file, so the save replaces it. It must not patch the agent bytes.
    expect(drive.text("/empty.md")).toBe("hi");
  });

  test("a rename of a stored file that an agent edited is refused, until the Mac reads the file", async () => {
    const { drive, client, logs } = setup({ "/from.md": "v1" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "from.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentWrite("/from.md", "agent v2");

    // An editor that moves the original away before it writes a new file (vim, for example) stops here.
    expect(await client.rename(root, "from.md", root, "from.md~")).toBe(5);
    expect(drive.text("/from.md")).toBe("agent v2");
    expect(drive.files.has("/from.md~")).toBe(false);
    expect(logs.some((l) => l.includes("rename of /from.md refused"))).toBe(true);

    expect(await client.readAll(fh)).toBe("agent v2");
    // The Mac still had the size of v1 for that READ, so the app can hold a cut text. The next READ fits.
    expect(await client.rename(root, "from.md", root, "to.md")).toBe(5);
    expect(await client.readAll(fh)).toBe("agent v2");
    expect(await client.rename(root, "from.md", root, "to.md")).toBe(0);
    expect(drive.text("/to.md")).toBe("agent v2");
  });

  test("a rename onto a name that the Mac looked up as absent gives a conflict copy when an agent made it later", async () => {
    const { drive, client, vfs } = setup({ "/tmp.md": "mac" }, 60_000, { now: fixedDate, listTtlMs: 60_000 });
    const root = await client.mnt();
    expect((await client.lookup(root, "report.md")).status).toBe(2);
    drive.agentWrite("/report.md", "agent report");
    (vfs as any).listings.get("/").at = 0; // the listing got old: the next one shows report.md

    expect(await client.rename(root, "tmp.md", root, "report.md")).toBe(0);
    expect(drive.text("/report.md")).toBe("agent report");
    expect(drive.text("/report (conflict 2026-12-10 143022).md")).toBe("mac");
  });

  test("a rename of a stored file that the Mac never read moves it with no check", async () => {
    const { drive, client } = setup({ "/from.md": "v1" });
    const root = await client.mnt();
    drive.agentWrite("/from.md", "agent v2");

    expect(await client.rename(root, "from.md", root, "to.md")).toBe(0);
    expect(drive.text("/to.md")).toBe("agent v2");
  });

  /** The server read the body, then an agent write landed, then it read the head row. */
  function tearNextRead(drive: MemDrive, newText: string) {
    const realRead = drive.read.bind(drive);
    drive.read = async (p) => {
      const stale = await realRead(p);
      drive.read = realRead;
      const version = drive.agentWrite(p, newText);
      return { ...stale, version, contentHash: sha256(enc(newText)) };
    };
  }

  test("a download whose bytes do not match its version is read again", async () => {
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: () => new Date(2026, 11, 10, 14, 30, 22) });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    tearNextRead(drive, "v2 bytes");
    const reads = () => drive.calls.filter((c) => c === "read /a.md").length;

    // The Mac sees the bytes of the version that the mount records: v2.
    expect(await client.readAll(fh)).toBe("v2 bytes");
    expect(reads()).toBe(2);
    // The Mac had the size of v1 for that READ. After one that fits, base 2 is right: a save with no
    // agent action is a plain save.
    expect(await client.readAll(fh)).toBe("v2 bytes");
    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac");
    expect(await client.commit(fh)).toBe(0);
    expect(drive.text("/a.md")).toBe("mac");
    expect(drive.writes.at(-1)).toEqual({ path: "/a.md", base: 2, version: 3 });
  });

  test("a download that stays torn fails the READ and records nothing", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    const realRead = drive.read.bind(drive);
    drive.read = async (p) => ({ ...(await realRead(p)), contentHash: "0".repeat(64) });
    await expect(client.readAll(fh)).rejects.toThrow(/5/);
    drive.read = realRead;
    expect(await client.readAll(fh)).toBe("v1");
  });

  test("a download that ends after a save does not move the base back", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    const realRead = drive.read.bind(drive);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    drive.read = async (p) => {
      const res = await realRead(p); // v1, taken before the save
      started();
      await gate;
      return res;
    };
    const slowRead = client.readAll(fh);
    await inFlight;
    drive.read = realRead;

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "v2");
    expect(await client.commit(fh)).toBe(0);
    release();
    await slowRead;

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "v3");
    expect(await client.commit(fh)).toBe(0);
    expect(drive.writes.at(-1)).toEqual({ path: "/a.md", base: 2, version: 3 });
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
  });

  test("an atomic save over a file that an agent deleted gives one conflict copy, and the next save makes the file", async () => {
    let sec = 22;
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: () => new Date(2026, 11, 10, 14, 30, sec) });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    drive.agentDelete("/a.md");
    const tmpDir = (await client.mkdir(root, ".TemporaryItems")).fh!;
    const atomicSave = async (text: string) => {
      const tmp = (await client.create(tmpDir, "save.tmp")).fh!;
      await client.write(tmp, 0, text);
      expect(await client.rename(tmpDir, "save.tmp", root, "a.md")).toBe(0);
      expect(await client.commit(tmp)).toBe(0);
    };

    await atomicSave("mac 1");
    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac 1");

    // The Mac now sees the file as gone: the next save makes it, and the one after is a normal save.
    sec = 25;
    await atomicSave("mac 2");
    await atomicSave("mac 3");
    expect(drive.text("/a.md")).toBe("mac 3");
    expect(drive.writes.slice(-2).map((w) => w.base)).toEqual([0, 3]);
    expect([...drive.files.keys()].sort()).toEqual(["/a (conflict 2026-12-10 143022).md", "/a.md"]);
  });

  test("the same through a stored temp file: one conflict copy, then the move makes the file", async () => {
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    drive.agentDelete("/a.md");
    const atomicSave = async (text: string) => {
      const tmp = (await client.create(root, "a.md.tmp")).fh!;
      await client.write(tmp, 0, text);
      expect(await client.commit(tmp)).toBe(0);
      expect(await client.rename(root, "a.md.tmp", root, "a.md")).toBe(0);
    };

    await atomicSave("mac 1");
    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac 1");

    await atomicSave("mac 2");
    expect(drive.text("/a.md")).toBe("mac 2");
    expect([...drive.files.keys()].sort()).toEqual(["/a (conflict 2026-12-10 143022).md", "/a.md"]);
  });

  test("an in-place save through an open handle, after an agent delete that the listing shows, gives a conflict copy", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentDelete("/a.md");
    expect((await client.lookup(root, "a.md")).status).toBe(2);

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac edit");
    expect(await client.commit(fh)).toBe(0);

    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
    expect(vfs.pending()).toEqual([]);
  });

  test("a file that the Mac never read and that is gone stays gone: a truncate of it is STALE", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    drive.agentDelete("/a.md");

    expect(await client.setattrSize(fh, 0)).toBe(70);
    expect(drive.writes).toEqual([]);
  });

  test("a download that ends after a remove does not bring the base back", async () => {
    const { drive, client } = setup({ "/a.md": "old" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    // The server sends the old bytes, and the reply arrives after the remove.
    const realRead = drive.read.bind(drive);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    drive.read = async (p) => {
      const res = await realRead(p);
      started();
      await gate;
      return res;
    };
    const slowRead = client.readAll(fh);
    await inFlight;
    drive.read = realRead;

    expect(await client.remove(root, "a.md")).toBe(0);
    release();
    await slowRead;
    drive.agentWrite("/a.md", "agent new");

    // The Mac never read the new file, so this save replaces it. A base from the old file would
    // make a conflict copy.
    const again = (await client.lookup(root, "a.md")).fh!;
    expect(await client.setattrSize(again, 0)).toBe(0);
    await client.write(again, 0, "mac");
    expect(await client.commit(again)).toBe(0);
    expect(drive.text("/a.md")).toBe("mac");
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
  });

  test("a conflict copy does not take the name of an unsaved file of the Mac", async () => {
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    const mine = (await client.create(root, "a (conflict 2026-12-10 143022).md")).fh!;
    await client.write(mine, 0, "my own file");
    drive.agentWrite("/a.md", "agent edit");

    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac edit");
    expect(await client.commit(fh)).toBe(0);
    expect(await client.commit(mine)).toBe(0);

    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("my own file");
    expect(drive.text("/a (conflict 2026-12-10 143022) 2.md")).toBe("mac edit");
  });

  test("CREATE with size 0 truncates when the listing shows the file as empty", async () => {
    const { drive, client } = setup({ "/empty.md": "" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    expect((await client.lookup(root, "empty.md")).status).toBe(0);
    drive.agentWrite("/empty.md", "agent data"); // the listing still says 0 bytes

    const fh = (await client.create(root, "empty.md", 0, 0)).fh!;
    await client.write(fh, 0, "hi");
    expect(await client.commit(fh)).toBe(0);

    expect(drive.text("/empty.md")).toBe("hi");
  });

  test("a FILE_SYNC write that ends as a conflict copy of a deleted file still replies OK", async () => {
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate, listTtlMs: 60_000 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentDelete("/a.md"); // the listing still shows the file

    expect((await client.stableWrite(fh, "mac", 2)).status).toBe(0);

    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac");
  });

  test("a conflict on an atomic save keeps the unsaved bytes of the target", async () => {
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    await client.write(fh, 0, "in place"); // not saved yet
    const tmp = (await client.create(root, "a.md.tmp")).fh!;
    await client.write(tmp, 0, "temp");
    expect(await client.commit(tmp)).toBe(0);
    drive.agentWrite("/a.md", "agent edit");

    expect(await client.rename(root, "a.md.tmp", root, "a.md")).toBe(0);
    expect(await client.commit(fh)).toBe(0);

    expect(drive.text("/a.md")).toBe("agent edit");
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("temp");
    expect(drive.text("/a (conflict 2026-12-10 143022) 2.md")).toBe("in place");
  });
});

describe("safe-save of macOS (the original is set aside, then the new file takes its name)", () => {
  const fixedDate = () => new Date(2026, 11, 10, 14, 30, 22);
  const TMP = "a.md.sb-682587d0-d6nBPn";
  const BAK = "a.md.sb-682587d0-BOh9EW";

  /** The NFS calls of the first TextEdit save of an open document, as traced on a real mount. */
  async function safeSave(client: NfsRpcClient, root: Uint8Array, text: string) {
    const tmpDir = (await client.mkdir(root, TMP)).fh!;
    const tmp = (await client.create(tmpDir, "a.md")).fh!;
    await client.write(tmp, 0, text);
    expect(await client.commit(tmp)).toBe(0);
    expect(await client.rename(root, "a.md", root, BAK)).toBe(0);
    expect(await client.rename(tmpDir, "a.md", root, "a.md")).toBe(0);
    expect(await client.rmdir(root, TMP)).toBe(0);
    expect(await client.remove(root, BAK)).toBe(0);
    expect(await client.commit(tmp)).toBe(0); // the handle follows the file to /a.md
  }

  test("with no agent edit: one upload against the base, no move, no delete, no temp name on the drive", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");

    await safeSave(client, root, "saved");

    expect(drive.writes).toEqual([{ path: "/a.md", base: 1, version: 2 }]);
    expect(drive.calls.filter((c) => c.startsWith("mv") || c.startsWith("rm"))).toEqual([]);
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
    expect(drive.text("/a.md")).toBe("saved");
    expect(await client.readdirNames(root)).toEqual([".metadata_never_index", "a.md"]);

    // A second save of the same kind sends the new base.
    await safeSave(client, root, "saved again");
    expect(drive.writes.at(-1)).toEqual({ path: "/a.md", base: 2, version: 3 });
  });

  test("the rename uploads before it replies, and the file then shows the time of the drive", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    const tmpDir = (await client.mkdir(root, TMP)).fh!;
    const tmp = (await client.create(tmpDir, "a.md")).fh!;
    await client.write(tmp, 0, "saved");
    expect(await client.rename(root, "a.md", root, BAK)).toBe(0);

    expect(await client.rename(tmpDir, "a.md", root, "a.md")).toBe(0);

    // No COMMIT and no idle time: NSDocument records the file time right after this rename,
    // and a time that changed later would make it report "changed by another application".
    expect(drive.text("/a.md")).toBe("saved");
    expect(vfs.pending()).toEqual([]);
    expect((await vfs.attr("/a.md")).mtimeMs).toBe(drive.mtimes.get("/a.md")!);
  });

  test("an upload that fails at that rename does not fail the rename, and the retry lands the bytes", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    const tmpDir = (await client.mkdir(root, TMP)).fh!;
    const tmp = (await client.create(tmpDir, "a.md")).fh!;
    await client.write(tmp, 0, "saved");
    const realWrite = drive.write.bind(drive);
    drive.write = async () => {
      drive.write = realWrite;
      throw new Error("offline");
    };

    expect(await client.rename(tmpDir, "a.md", root, "a.md")).toBe(0);
    expect(vfs.pending()).toEqual(["/a.md"]);
    // NSDocument sends no COMMIT after that rename: the retry timer (20 ms here) must land the bytes.
    const deadline = Date.now() + 2_000;
    while (vfs.pending().length > 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(vfs.pending()).toEqual([]);
    expect(drive.text("/a.md")).toBe("saved");
  });

  test("a lookup while that upload runs gets a handle that stays valid", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    const tmpDir = (await client.mkdir(root, TMP)).fh!;
    const tmp = (await client.create(tmpDir, "a.md")).fh!;
    await client.write(tmp, 0, "saved");
    expect(await client.rename(root, "a.md", root, BAK)).toBe(0);
    const hold = holdUploads(drive);

    const renamed = client.rename(tmpDir, "a.md", root, "a.md");
    await hold.started;
    const during = (await client.lookup(root, "a.md")).fh!;
    hold.release();
    expect(await renamed).toBe(0);

    expect(await client.readAll(during)).toBe("saved");
    expect(await client.readAll(tmp)).toBe("saved");
  });

  test("unsaved bytes of the original upload first; with an agent edit the save stops and nothing is replaced", async () => {
    const clean = setup({ "/a.md": "v1" });
    const root1 = await clean.client.mnt();
    const fh1 = (await clean.client.lookup(root1, "a.md")).fh!;
    expect(await clean.client.readAll(fh1)).toBe("v1");
    await clean.client.write(fh1, 0, "in place"); // not saved yet
    await safeSave(clean.client, root1, "saved");
    expect(clean.drive.writes).toEqual([
      { path: "/a.md", base: 1, version: 2 },
      { path: "/a.md", base: 2, version: 3 },
    ]);
    expect(clean.drive.text("/a.md")).toBe("saved");

    const edited = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root2 = await edited.client.mnt();
    const fh2 = (await edited.client.lookup(root2, "a.md")).fh!;
    expect(await edited.client.readAll(fh2)).toBe("v1");
    await edited.client.write(fh2, 0, "in place");
    edited.drive.agentWrite("/a.md", "agent edit");
    const tmpDir = (await edited.client.mkdir(root2, TMP)).fh!;
    const tmp = (await edited.client.create(tmpDir, "a.md")).fh!;
    await edited.client.write(tmp, 0, "saved");

    expect(await edited.client.rename(root2, "a.md", root2, BAK)).toBe(5);

    expect(edited.drive.text("/a.md")).toBe("agent edit");
    expect(edited.drive.text("/a (conflict 2026-12-10 143022).md")).toBe("in place");
    expect((await edited.client.lookup(root2, "a.md")).status).toBe(0);
    expect((await edited.client.lookup(root2, BAK)).status).toBe(2);
  });

  test("a file with unsaved bytes cannot move to another memory-only name either", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    await client.write(fh, 0, "in place");
    expect(await client.rename(root, "a.md", root, "._a.md")).toBe(13);
    expect(await client.commit(fh)).toBe(0);
    expect(drive.text("/a.md")).toBe("in place");
  });

  test("a file that was set aside shows again when another file lands on its name or on its stand-in", async () => {
    // A stored file lands on the name, and a conflict sends it to a conflict copy.
    const onName = setup({ "/a.md": "v1", "/other.md": "other" }, 60_000, { now: fixedDate });
    const root1 = await onName.client.mnt();
    expect(await onName.client.readAll((await onName.client.lookup(root1, "a.md")).fh!)).toBe("v1");
    onName.drive.agentWrite("/a.md", "agent edit");
    expect(await onName.client.rename(root1, "a.md", root1, BAK)).toBe(0);
    expect(await onName.client.rename(root1, "other.md", root1, "a.md")).toBe(0);
    expect(onName.drive.text("/a (conflict 2026-12-10 143022).md")).toBe("other");
    expect(await onName.client.readAll((await onName.client.lookup(root1, "a.md")).fh!)).toBe("agent edit");

    // A memory-only file lands on the stand-in.
    const onStandIn = setup({ "/a.md": "v1" });
    const root2 = await onStandIn.client.mnt();
    expect(await onStandIn.client.rename(root2, "a.md", root2, BAK)).toBe(0);
    const meta = (await onStandIn.client.create(root2, "._x")).fh!;
    await onStandIn.client.write(meta, 0, "meta");
    expect(await onStandIn.client.rename(root2, "._x", root2, BAK)).toBe(0);
    expect(await onStandIn.client.readAll((await onStandIn.client.lookup(root2, "a.md")).fh!)).toBe("v1");
  });

  test("a set-aside that fails on the drive read leaves no base behind", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt(); // the Mac never read a.md
    const realRead = drive.read.bind(drive);
    drive.read = async () => {
      drive.read = realRead;
      throw new FsError(5, "timeout");
    };
    expect(await client.rename(root, "a.md", root, BAK)).toBe(5);
    drive.agentWrite("/a.md", "agent v2");

    // No base: the Mac still never read the file, so it moves with no check.
    expect(await client.rename(root, "a.md", root, "b.md")).toBe(0);
    expect(drive.text("/b.md")).toBe("agent v2");
  });

  test("a new file that is not on the drive yet uploads first, then the save goes against that version", async () => {
    const { drive, client } = setup({});
    const root = await client.mnt();
    const fh = (await client.create(root, "a.md")).fh!;
    await client.write(fh, 0, "first"); // not saved yet

    await safeSave(client, root, "saved");

    expect(drive.writes).toEqual([
      { path: "/a.md", base: 0, version: 1 },
      { path: "/a.md", base: 1, version: 2 },
    ]);
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
  });

  test("a write that lands while the unsaved bytes of the original upload stops the save, and loses nothing", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    await client.write(fh, 0, "edit1");
    const hold = holdUploads(drive);

    const renamed = client.rename(root, "a.md", root, BAK);
    await hold.started;
    await client.write(fh, 5, "+edit2");
    hold.release();

    expect(await renamed).toBe(5);
    expect((await client.lookup(root, "a.md")).status).toBe(0);
    expect(await client.commit(fh)).toBe(0);
    expect(drive.text("/a.md")).toBe("edit1+edit2");
  });

  test("a rename onto a stand-in that fails keeps the set-aside file hidden, and the put-back still works", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1", "/b.md": "b1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    expect(await client.rename(root, "a.md", root, BAK)).toBe(0);
    const b = (await client.lookup(root, "b.md")).fh!;
    expect(await client.readAll(b)).toBe("b1");
    await client.write(b, 0, "b2");
    drive.agentWrite("/b.md", "agent b");

    expect(await client.rename(root, "b.md", root, BAK)).toBe(5); // the unsaved bytes of b.md conflict

    expect((await client.lookup(root, "a.md")).status).toBe(2);
    expect(await client.rename(root, BAK, root, "a.md")).toBe(0);
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    expect(vfs.pending()).toEqual([]);
    expect(drive.writes.filter((w) => w.path === "/a.md")).toEqual([]);
  });

  test("a listing that is read during the upload of the save does not bring back the time of the Mac", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    const tmpDir = (await client.mkdir(root, TMP)).fh!;
    const tmp = (await client.create(tmpDir, "a.md")).fh!;
    await client.write(tmp, 0, "saved");
    expect(await client.rename(root, "a.md", root, BAK)).toBe(0);
    const hold = holdUploads(drive);

    const renamed = client.rename(tmpDir, "a.md", root, "a.md");
    await hold.started;
    await client.readdirNames(root); // loads the listing of the folder while the upload runs
    hold.release();
    expect(await renamed).toBe(0);

    expect((await vfs.attr("/a.md")).mtimeMs).toBe(drive.mtimes.get("/a.md")!);
  });

  test("a listing that was asked for before the upload ended does not hide the new file", async () => {
    const { drive, client } = setup({}, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const tmpDir = (await client.mkdir(root, ".TemporaryItems")).fh!;
    const tmp = (await client.create(tmpDir, "save.tmp")).fh!;
    await client.write(tmp, 0, "new file");
    const hold = holdUploads(drive);
    const realList = drive.list.bind(drive);
    let releaseList!: () => void;
    const listGate = new Promise<void>((r) => (releaseList = r));
    let listed!: () => void;
    const listStarted = new Promise<void>((r) => (listed = r));

    const renamed = client.rename(tmpDir, "save.tmp", root, "n.md");
    await hold.started;
    drive.list = async (dir) => {
      const before = await realList(dir); // the folder before the upload landed
      drive.list = realList;
      listed();
      await listGate;
      return before;
    };
    const slowReaddir = client.readdirNames(root);
    await listStarted;
    hold.release();
    expect(await renamed).toBe(0);
    releaseList();
    await slowReaddir;

    expect((await client.lookup(root, "n.md")).status).toBe(0);
    expect(drive.text("/n.md")).toBe("new file");
  });

  test("a safe-save file that an older mount left on the drive can be removed", async () => {
    const { drive, client } = setup({ "/a.md": "v1", "/a.md.sb-1f-AbCdEf": "leftover" });
    const root = await client.mnt();
    expect(await client.remove(root, "a.md.sb-1f-AbCdEf")).toBe(0);
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
  });

  test("the stand-in can be removed while the server is away", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    expect(await client.rename(root, "a.md", root, BAK)).toBe(0);
    const realList = drive.list.bind(drive);
    drive.list = async () => {
      throw new FsError(5, "offline");
    };
    expect(await client.remove(root, BAK)).toBe(0);
    drive.list = realList;
    expect((await client.lookup(root, "a.md")).status).toBe(0);
  });

  test("after an agent edit: the file keeps the agent bytes and the Mac bytes go to a conflict copy", async () => {
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    drive.agentWrite("/a.md", "agent edit");

    await safeSave(client, root, "mac edit");

    expect(drive.text("/a.md")).toBe("agent edit");
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
    expect(drive.calls.filter((c) => c.startsWith("mv") || c.startsWith("rm"))).toEqual([]);
    expect([...drive.files.keys()].sort()).toEqual(["/a (conflict 2026-12-10 143022).md", "/a.md"]);
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("agent edit");
  });

  test("after an agent delete: a conflict copy, and the file stays deleted", async () => {
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate, listTtlMs: 60_000 });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    drive.agentDelete("/a.md"); // the listing still shows the file, and its bytes are cached

    await safeSave(client, root, "mac edit");

    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
  });

  test("of a file that the Mac never read: the version of now is the base", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    drive.agentWrite("/a.md", "v2");

    await safeSave(client, root, "saved");

    expect(drive.writes).toEqual([{ path: "/a.md", base: 2, version: 3 }]);
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
  });

  test("between the two renames the Mac sees the stand-in and not the file, and the drive file does not move", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");

    expect(await client.rename(root, "a.md", root, BAK)).toBe(0);

    expect((await client.lookup(root, "a.md")).status).toBe(2);
    expect(await client.readdirNames(root)).toEqual([".metadata_never_index", BAK]);
    expect(await client.readAll((await client.lookup(root, BAK)).fh!)).toBe("v1");
    expect([...drive.files.keys()]).toEqual(["/a.md"]);
    expect(drive.calls.filter((c) => c.startsWith("mv"))).toEqual([]);
  });

  test("a save that stops halfway loses nothing: without the stand-in, or with it put back, the file shows again", async () => {
    const dropped = setup({ "/a.md": "v1" });
    const root1 = await dropped.client.mnt();
    expect(await dropped.client.rename(root1, "a.md", root1, BAK)).toBe(0);
    expect(await dropped.client.remove(root1, BAK)).toBe(0);
    expect(await dropped.client.readAll((await dropped.client.lookup(root1, "a.md")).fh!)).toBe("v1");
    expect(dropped.drive.calls.filter((c) => c.startsWith("mv") || c.startsWith("rm") || c.startsWith("write"))).toEqual([]);

    const restored = setup({ "/a.md": "v1" });
    const root2 = await restored.client.mnt();
    expect(await restored.client.rename(root2, "a.md", root2, BAK)).toBe(0);
    expect(await restored.client.rename(root2, BAK, root2, "a.md")).toBe(0);
    expect(await restored.client.readAll((await restored.client.lookup(root2, "a.md")).fh!)).toBe("v1");
    expect(await restored.client.readdirNames(root2)).toEqual([".metadata_never_index", "a.md"]);
    expect(restored.vfs.pending()).toEqual([]); // nothing waits to upload: the drive file never moved
    expect(restored.drive.calls.filter((c) => c.startsWith("mv") || c.startsWith("rm") || c.startsWith("write"))).toEqual([]);
  });

  test("a stored file still cannot move to another memory-only name", async () => {
    const { client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    expect(await client.rename(root, "a.md", root, "._a.md")).toBe(13);
  });
});

describe("the base after an agent delete", () => {
  const fixedDate = () => new Date(2026, 11, 10, 14, 30, 22);

  test("unsaved bytes of the target still end as a conflict copy after a rename conflict on the deleted target", async () => {
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate, listTtlMs: 60_000 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    await client.write(fh, 0, "in place"); // not saved yet
    const tmp = (await client.create(root, "a.md.tmp")).fh!;
    await client.write(tmp, 0, "temp");
    expect(await client.commit(tmp)).toBe(0);
    drive.agentDelete("/a.md");

    expect(await client.rename(root, "a.md.tmp", root, "a.md")).toBe(0);
    expect(await client.commit(fh)).toBe(0);

    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("temp");
    expect(drive.text("/a (conflict 2026-12-10 143022) 2.md")).toBe("in place");
  });

  test("a write that lands while the conflict copy uploads does not make the deleted file again", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate, listTtlMs: 60_000 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "chunk1");
    drive.agentDelete("/a.md");
    const realWrite = drive.write.bind(drive);
    let second: Promise<void> | undefined;
    drive.write = async (p, bytes, base) => {
      if (p.includes("(conflict") && !second) second = client.write(fh, 6, "+chunk2");
      return realWrite(p, bytes, base);
    };

    expect(await client.commit(fh)).toBe(0);
    await second;
    expect(await client.commit(fh)).toBe(0);

    // The handle and the write that landed during the copy upload follow the copy.
    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("chunk1+chunk2");
    expect([...drive.files.keys()]).toEqual(["/a (conflict 2026-12-10 143022).md"]);
    expect(vfs.pending()).toEqual([]);
  });

  test("the handle of a file that an agent deleted is stale, so that the client looks the name up again", async () => {
    const { drive, client } = setup({ "/a.md": "v1" });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    drive.agentDelete("/a.md");

    // With NOENT here the macOS client kept the name, and "echo x > a.md" failed for good.
    const getattr = await client.rpc(PROG_NFS, 1, (w) => w.opaque(fh));
    expect(getattr.u32()).toBe(70);
    const access = await client.rpc(PROG_NFS, 4, (w) => w.opaque(fh).u32(0x3f));
    expect(access.u32()).toBe(70);
    await expect(client.readAll(fh)).rejects.toThrow(/70/);
    // The name itself is plainly not there.
    expect((await client.lookup(root, "a.md")).status).toBe(2);
  });

  test("a create after an agent delete goes to a conflict copy once, and the next create makes the file", async () => {
    let sec = 22;
    const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: () => new Date(2026, 11, 10, 14, 30, sec) });
    const root = await client.mnt();
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    drive.agentDelete("/a.md");
    expect((await client.lookup(root, "a.md")).status).toBe(2); // the Mac kernel sees the delete, the app does not

    // open(O_CREAT | O_TRUNC) of an editor that still shows the old text.
    const first = (await client.create(root, "a.md", 0, 0)).fh!;
    await client.write(first, 0, "mac edit");
    expect(await client.commit(first)).toBe(0);
    expect(drive.files.has("/a.md")).toBe(false);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");

    sec = 25;
    const second = (await client.create(root, "a.md", 0, 0)).fh!;
    await client.write(second, 0, "mac new");
    expect(await client.commit(second)).toBe(0);
    expect(drive.text("/a.md")).toBe("mac new");
    expect([...drive.files.keys()].sort()).toEqual(["/a (conflict 2026-12-10 143022).md", "/a.md"]);
  });

  test("a conflict copy that takes the name of a deleted file does not reuse its old handle", async () => {
    const COPY = "a (conflict 2026-12-10 143022).md";
    const { drive, client } = setup({ "/a.md": "v1", [`/${COPY}`]: "old copy", "/tmp.md": "temp" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const old = (await client.lookup(root, COPY)).fh!;
    expect(await client.readAll(old)).toBe("old copy");
    drive.agentDelete(`/${COPY}`);
    expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
    drive.agentWrite("/a.md", "agent edit");

    expect(await client.rename(root, "tmp.md", root, "a.md")).toBe(0);

    expect(drive.text(`/${COPY}`)).toBe("temp");
    await expect(client.readAll(old)).rejects.toThrow(/70/); // NFS3ERR_STALE, not the bytes of the new file
  });

  test("after the conflict copy, a file that an agent makes at that name is not replaced by a rename", async () => {
    const { drive, client } = setup({ "/a.md": "v1", "/draft.md": "draft" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "mac edit");
    drive.agentDelete("/a.md");
    expect(await client.commit(fh)).toBe(0);
    drive.agentWrite("/a.md", "brand new agent file");

    expect(await client.rename(root, "draft.md", root, "a.md")).toBe(0);

    expect(drive.text("/a.md")).toBe("brand new agent file");
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
    expect(drive.text("/a (conflict 2026-12-10 143022) 2.md")).toBe("draft");
  });
});

describe("a read while the Mac has the size of an older version", () => {
  const save = async (client: NfsRpcClient, fh: Uint8Array, text: string) => {
    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, text);
    expect(await client.commit(fh)).toBe(0);
  };
  const conflictCopy = (drive: MemDrive) => {
    const copy = [...drive.files.keys()].find((p) => p.includes("(conflict "));
    return copy && drive.text(copy);
  };

  test("the reply has the size of its bytes, and the next question the new time as well", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "old" }, 60_000, { listTtlMs: 60_000 });
    expect((await client.lookup(await client.mnt(), "a.md")).status).toBe(0);
    drive.agentWrite("/a.md", "longer than before");

    const res = await vfs.read("/a.md", 0, 1024);
    expect(new TextDecoder().decode(res.data)).toBe("longer than before");
    expect(res.attr.size).toBe(res.data.length);
    expect(await vfs.attr("/a.md")).toMatchObject({ size: res.data.length, mtimeMs: drive.mtimes.get("/a.md")! });
  });

  // The Mac cuts or pads the bytes to the size it had before the READ. "loaded": our listing is as old as that size.
  // "expired": the listing is new, and only the Mac still has the old size.
  for (const [listing, listTtlMs] of [["loaded", 60_000], ["expired", 0]] as const) {
    for (const change of ["the longer text of an agent", "x"]) {
      test(`a save after it does not replace "${change}" (listing ${listing})`, async () => {
        const { drive, client } = setup({ "/a.md": "0123456789" }, 60_000, { listTtlMs });
        const fh = (await client.lookup(await client.mnt(), "a.md")).fh!;
        drive.agentWrite("/a.md", change);
        await client.readAll(fh);

        await save(client, fh, "a cut or padded text");
        expect(drive.text("/a.md")).toBe(change);
        expect(conflictCopy(drive)).toBe("a cut or padded text");
      });
    }
  }

  test("a save after a second read, which fits, is a plain save", async () => {
    const { drive, client } = setup({ "/a.md": "old" }, 60_000, { listTtlMs: 60_000 });
    const fh = (await client.lookup(await client.mnt(), "a.md")).fh!;
    drive.agentWrite("/a.md", "longer than before");
    await client.readAll(fh);
    await client.readAll(fh);

    await save(client, fh, "the text of the Mac");
    expect(drive.text("/a.md")).toBe("the text of the Mac");
    expect(conflictCopy(drive)).toBeUndefined();
  });

  // A large file takes several READs, and the first reply tells the Mac the new size. The later ones
  // belong to the same cut read.
  for (const change of ["the longer text of an agent", "agent"]) {
    test(`a save after a cut read of two READs does not replace "${change}"`, async () => {
      const { drive, client } = setup({ "/a.md": "0123456789" }, 60_000, { listTtlMs: 60_000 });
      const fh = (await client.lookup(await client.mnt(), "a.md")).fh!;
      drive.agentWrite("/a.md", change);
      await client.readAt(fh, 0, 4);
      await client.readAt(fh, 4, 4);

      await save(client, fh, "a cut or padded text");
      expect(drive.text("/a.md")).toBe(change);
      expect(conflictCopy(drive)).toBe("a cut or padded text");
    });
  }

  // READs that run at the same time share one download, and they can arrive in any order.
  test("a READ from the start counts when a later one asked the drive first", async () => {
    const { drive, client } = setup({ "/a.md": "0123456789" }, 60_000, { listTtlMs: 0 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    await client.readAll(fh);
    drive.agentWrite("/a.md", "9876543210");
    await client.lookup(root, "a.md");

    await Promise.all([client.readAt(fh, 4, 4), client.readAt(fh, 0, 4)]);
    expect(drive.calls.filter((c) => c === "read /a.md")).toHaveLength(2);
    await save(client, fh, "the text of the Mac");
    expect(drive.text("/a.md")).toBe("the text of the Mac");
    expect(conflictCopy(drive)).toBeUndefined();
  });

  test("a save after a READ of the middle of an unchanged file is a plain save", async () => {
    const { drive, client } = setup({ "/a.md": "0123456789" }, 60_000, { listTtlMs: 60_000 });
    const fh = (await client.lookup(await client.mnt(), "a.md")).fh!;
    await client.readAt(fh, 4, 4);

    await save(client, fh, "the text of the Mac");
    expect(drive.text("/a.md")).toBe("the text of the Mac");
    expect(conflictCopy(drive)).toBeUndefined();
  });

  test("a file that did not fit into a folder reply keeps the size that the Mac has", async () => {
    const { drive, client } = setup({ "/a.md": "a", "/b.md": "0123456789" }, 60_000, { listTtlMs: 0 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "b.md")).fh!;
    drive.agentWrite("/b.md", "the longer text of an agent");

    // READDIRPLUS with room for some entries only: the reply ends before b.md.
    const page = async (maxcount: number) => {
      const r = await client.rpc(100003, 17, (w) => w.opaque(root).u64(0).fixed(new Uint8Array(8)).u32(maxcount).u32(maxcount));
      expect(r.u32()).toBe(0);
      if (r.bool()) r.fixed(84);
      r.fixed(8);
      const names: string[] = [];
      while (r.bool()) {
        r.u64();
        names.push(r.string(255));
        r.u64();
        if (r.bool()) r.fixed(84);
        if (r.bool()) r.opaque(64);
      }
      return names;
    };
    let maxcount = 200;
    while (!(await page(maxcount)).includes("a.md")) maxcount += 40;
    expect(await page(maxcount)).not.toContain("b.md");

    await client.readAll(fh);
    await save(client, fh, "0123456789 mac");
    expect(drive.text("/b.md")).toBe("the longer text of an agent");
    expect(conflictCopy(drive)).toBe("0123456789 mac");
  });

  test("an append at the old end does not overwrite what an agent appended", async () => {
    const { drive, client } = setup({ "/log.md": "one\n" }, 60_000, { listTtlMs: 60_000 });
    const fh = (await client.lookup(await client.mnt(), "log.md")).fh!;
    drive.agentWrite("/log.md", "one\nagent line\n");
    await client.write(fh, 4, "mac\n");
    expect(await client.commit(fh)).toBe(0);
    expect(drive.text("/log.md")).toBe("one\nagent line\n");
    expect(conflictCopy(drive)).toBeDefined();
  });
});

describe("what the Mac itself removed leaves no base", () => {
  const fixedDate = () => new Date(2026, 11, 10, 14, 30, 22);

  test("a plain save is not hidden by a folder listing that was asked for before the upload landed", async () => {
    const { drive, vfs, client } = setup({}, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const fh = (await client.create(root, "n.md")).fh!;
    await client.write(fh, 0, "hello");
    (vfs as any).listings.get("/").at = 0; // the cached listing of the folder is old now
    const hold = holdUploads(drive);
    const realList = drive.list.bind(drive);
    let releaseList!: () => void;
    const listGate = new Promise<void>((r) => (releaseList = r));
    let listed!: () => void;
    const listStarted = new Promise<void>((r) => (listed = r));

    const committed = client.commit(fh);
    await hold.started;
    drive.list = async (dir) => {
      const before = await realList(dir); // the folder before the upload landed
      drive.list = realList;
      listed();
      await listGate;
      return before;
    };
    const slowLookup = client.lookup(root, "other.md");
    await listStarted;
    hold.release();
    expect(await committed).toBe(0);
    releaseList();
    await slowLookup;

    expect((await client.lookup(root, "n.md")).status).toBe(0);
    expect(await client.readAll(fh)).toBe("hello");
  });

  for (const [listing, listTtlMs, retryStatus] of [["old", 60_000, 0], ["fresh", 0, 2]] as const) {
    test(`a remove whose reply was lost, with a ${listing} listing: the retry returns ${retryStatus}, and the next create is a plain new file`, async () => {
      const { drive, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate, listTtlMs });
      const root = await client.mnt();
      expect(await client.readAll((await client.lookup(root, "a.md")).fh!)).toBe("v1");
      const realRemove = drive.remove.bind(drive);
      drive.remove = async (p) => {
        drive.remove = realRemove;
        await realRemove(p); // the drive took it
        throw new Error("timeout");
      };
      expect(await client.remove(root, "a.md")).toBe(5);
      expect(await client.remove(root, "a.md")).toBe(retryStatus); // the client sends it again

      const fh = (await client.create(root, "a.md")).fh!;
      await client.write(fh, 0, "new");
      expect(await client.commit(fh)).toBe(0);
      expect(drive.text("/a.md")).toBe("new");
      expect([...drive.files.keys()]).toEqual(["/a.md"]);
    });
  }

  test("a remove of a file with unsaved bytes that an agent deleted drops the bytes, with no conflict copy later", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { now: fixedDate, listTtlMs: 60_000 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(fh)).toBe("v1");
    await client.write(fh, 0, "draft"); // not saved
    drive.agentDelete("/a.md"); // the listing still shows the file

    expect(await client.remove(root, "a.md")).toBe(0);
    await vfs.flushAll();
    expect(vfs.pending()).toEqual([]);
    expect([...drive.files.keys()]).toEqual([]);
  });

  test("a remove that cannot reach the server keeps the unsaved bytes and their idle upload", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 150);
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    await client.write(fh, 0, "draft"); // the idle upload is due in 150 ms
    const realList = drive.list.bind(drive);
    drive.list = async () => {
      drive.list = realList;
      throw new FsError(5, "offline");
    };
    expect(await client.remove(root, "a.md")).toBe(5);

    // Nothing else touches the file: the idle upload alone must still land the bytes.
    const deadline = Date.now() + 2_000;
    while (vfs.pending().length > 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(vfs.pending()).toEqual([]);
    expect(drive.text("/a.md")).toBe("draft");
  });

  test("rm -rf of a stored folder, then mkdir of the same name, works with a cached listing", async () => {
    const { drive, client } = setup({ "/dir/a.md": "v1" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const dir = (await client.lookup(root, "dir")).fh!;
    expect(await client.remove(dir, "a.md")).toBe(0);
    expect(await client.rmdir(root, "dir")).toBe(0);

    expect(await client.readdirNames(root)).toEqual([".metadata_never_index"]);
    const again = await client.mkdir(root, "dir");
    expect(again.status).toBe(0);
    const fh = (await client.create(again.fh!, "a.md")).fh!;
    await client.write(fh, 0, "new");
    expect(await client.commit(fh)).toBe(0);
    expect(drive.text("/dir/a.md")).toBe("new");
    expect([...drive.files.keys()]).toEqual(["/dir/a.md"]);
  });

  test("a folder cannot be renamed into itself", async () => {
    const { client } = setup({});
    const root = await client.mnt();
    const a = (await client.mkdir(root, "a")).fh!;
    expect(await client.rename(root, "a", a, "x")).toBe(22);
    expect((await client.lookup(root, "a")).status).toBe(0);
  });

  test("a plain save shows the time of the drive right after COMMIT", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const fh = (await client.lookup(root, "a.md")).fh!;
    expect(await client.setattrSize(fh, 0)).toBe(0);
    await client.write(fh, 0, "v2");
    expect(await client.commit(fh)).toBe(0);
    expect((await vfs.attr("/a.md")).mtimeMs).toBe(drive.mtimes.get("/a.md")!);
  });

  test("a save in a folder whose last file an agent deleted still ends, as a conflict copy", async () => {
    const TMP = "a.md.sb-682587d0-d6nBPn";
    const BAK = "a.md.sb-682587d0-BOh9EW";
    const { drive, client } = setup({ "/sub/a.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    const sub = (await client.lookup(root, "sub")).fh!;
    expect(await client.readAll((await client.lookup(sub, "a.md")).fh!)).toBe("v1");
    const tmpDir = (await client.mkdir(sub, TMP)).fh!;
    const tmp = (await client.create(tmpDir, "a.md")).fh!;
    await client.write(tmp, 0, "mac edit");
    expect(await client.rename(sub, "a.md", sub, BAK)).toBe(0);
    drive.agentDelete("/sub/a.md"); // the stored folder is gone with its last file

    expect(await client.rename(tmpDir, "a.md", sub, "a.md")).toBe(0);

    expect(drive.files.has("/sub/a.md")).toBe(false);
    expect(drive.text("/sub/a (conflict 2026-12-10 143022).md")).toBe("mac edit");
  });

  test("a folder that is gone makes its handle stale for a listing, a lookup and a create in it", async () => {
    const { drive, client } = setup({ "/sub/a.md": "v1" });
    const root = await client.mnt();
    const sub = (await client.lookup(root, "sub")).fh!;
    drive.agentDelete("/sub/a.md");

    await expect(client.readdirNames(sub)).rejects.toThrow(/70/);
    expect((await client.lookup(sub, "a.md")).status).toBe(70);
    expect((await client.create(sub, "b.md")).status).toBe(70);
  });

  test("after an agent delete, the handle writes into its conflict copy, and a write with no truncate to an unread file is stale", async () => {
    const { drive, client } = setup({ "/a.md": "v1", "/b.md": "v1" }, 60_000, { now: fixedDate });
    const root = await client.mnt();
    // a.md: the Mac read it, so the first truncate ends as a conflict copy. The second one is stale.
    const a = (await client.lookup(root, "a.md")).fh!;
    expect(await client.readAll(a)).toBe("v1");
    drive.agentDelete("/a.md");
    expect(await client.setattrSize(a, 0)).toBe(0);
    await client.write(a, 0, "mac");
    expect(await client.commit(a)).toBe(0);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac");
    // The handle now is the copy: a second save through it updates the copy, and a.md stays gone.
    expect(await client.setattrSize(a, 0)).toBe(0);
    await client.write(a, 0, "mac 2");
    expect(await client.commit(a)).toBe(0);
    expect(drive.text("/a (conflict 2026-12-10 143022).md")).toBe("mac 2");
    expect(drive.files.has("/a.md")).toBe(false);
    // b.md: the Mac never read it. A write with no truncate finds no file.
    const b = (await client.lookup(root, "b.md")).fh!;
    drive.agentDelete("/b.md");
    expect((await client.stableWrite(b, "x", 0)).status).toBe(70);
    expect(drive.files.has("/b.md")).toBe(false);
  });
});

describe("the folder listing after a save or a remove by the Mac", () => {
  /** Count the listing calls that reach the drive. */
  function countLists(drive: MemDrive): { n: number } {
    const calls = { n: 0 };
    const realList = drive.list.bind(drive);
    drive.list = (dir) => (calls.n++, realList(dir));
    return calls;
  }

  test("saving and removing many files does not list the folder again for each one", async () => {
    const { drive, vfs, client } = setup({ "/dir/old.md": "v1" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const dir = (await client.lookup(root, "dir")).fh!;
    const lists = countLists(drive);
    const names = Array.from({ length: 10 }, (_, i) => `n${i}.md`);
    for (const name of names) {
      expect((await client.lookup(dir, name)).status).toBe(2);
      const fh = (await client.create(dir, name)).fh!;
      await client.write(fh, 0, name);
      expect(await client.commit(fh)).toBe(0);
    }
    expect(lists.n).toBe(1);

    // The next readdir needs the time of the drive for the saved files: one listing for all of them.
    expect((await client.readdirNames(dir)).sort()).toEqual([...names, "old.md"]);
    for (const name of names) expect((await vfs.attr(`/dir/${name}`)).mtimeMs).toBe(drive.mtimes.get(`/dir/${name}`)!);
    expect(lists.n).toBe(2);

    for (const name of names) expect(await client.remove(dir, name)).toBe(0);
    expect(await client.readdirNames(dir)).toEqual(["old.md"]);
    expect((await client.lookup(dir, "n0.md")).status).toBe(2);
    expect(lists.n).toBe(2);
    expect([...drive.files.keys()]).toEqual(["/dir/old.md"]);
  });

  test("a saved file that is removed before the next listing is gone, on the mount and on the drive", async () => {
    const { drive, client } = setup({ "/dir/old.md": "v1" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const dir = (await client.lookup(root, "dir")).fh!;
    const fh = (await client.create(dir, "n.md")).fh!;
    await client.write(fh, 0, "x");
    expect(await client.commit(fh)).toBe(0);
    expect(await client.remove(dir, "n.md")).toBe(0);
    expect((await client.lookup(dir, "n.md")).status).toBe(2);
    expect(await client.readdirNames(dir)).toEqual(["old.md"]);
    expect([...drive.files.keys()]).toEqual(["/dir/old.md"]);
  });

  test("the saves of the Mac do not make the listing live longer: a file of an agent shows when it gets old", async () => {
    const { drive, vfs, client } = setup({ "/a.md": "v1" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    expect((await client.lookup(root, "agent.md")).status).toBe(2);
    const loadedAt = (vfs as any).listings.get("/").at;
    drive.agentWrite("/agent.md", "from an agent");
    const fh = (await client.create(root, "n.md")).fh!;
    await client.write(fh, 0, "x");
    expect(await client.commit(fh)).toBe(0);
    expect((vfs as any).listings.get("/").at).toBe(loadedAt);
    (vfs as any).listings.get("/").at = 0; // the listing is old now
    expect((await client.lookup(root, "agent.md")).status).toBe(0);
  });

  test("an rm -r does not report a folder as gone while it holds a file that an agent made meanwhile", async () => {
    const { drive, client } = setup({ "/dir/a.md": "x" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const dir = (await client.lookup(root, "dir")).fh!;
    expect(await client.readdirNames(dir)).toEqual(["a.md"]);
    drive.agentWrite("/dir/agent.md", "from an agent");
    expect(await client.remove(dir, "a.md")).toBe(0);
    expect(await client.rmdir(root, "dir")).toBe(66); // NFS3ERR_NOTEMPTY
    expect(await client.readdirNames(dir)).toEqual(["agent.md"]);
  });

  test("Finder metadata that another client stored stays on the drive, so it still shows after a remove", async () => {
    const { drive, client } = setup({ "/dir/.DS_Store": "theirs" }, 60_000, { listTtlMs: 60_000 });
    const root = await client.mnt();
    const dir = (await client.lookup(root, "dir")).fh!;
    expect(await client.remove(dir, ".DS_Store")).toBe(0);
    expect(drive.files.has("/dir/.DS_Store")).toBe(true);
    expect(await client.readdirNames(dir)).toEqual([".DS_Store"]);
  });
});
