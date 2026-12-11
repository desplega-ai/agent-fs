// Minimal NFSv3 / MOUNT v3 ONC RPC test client.
// Works both in-process against an NfsServer (unit tests) and over TCP record-marked
// RPC against `agent-fs mount --serve-only` (e2e tests).

import { connect, type Socket } from "node:net";
import type { NfsServer } from "./server.js";
import { XdrReader, XdrWriter } from "./xdr.js";

export const PROG_NFS = 100003;
export const PROG_MOUNT = 100005;

export type RpcTransport = (record: Uint8Array) => Promise<Uint8Array>;

const enc = (s: string) => new TextEncoder().encode(s);

function assertEq(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export function buildRpcCall(
  xid: number,
  prog: number,
  proc: number,
  args: (w: XdrWriter) => void = () => {}
): Uint8Array {
  const w = new XdrWriter().u32(xid).u32(0).u32(2).u32(prog).u32(3).u32(proc);
  w.u32(1).opaque(new XdrWriter().u32(0).string("mac").u32(501).u32(20).u32(0).bytes()); // AUTH_SYS
  w.u32(0).opaque(new Uint8Array(0));
  args(w);
  return w.bytes();
}

export function skipFattr(r: XdrReader): void {
  r.fixed(84);
}

export class NfsRpcClient {
  private nextXid = 1;

  constructor(
    private send: RpcTransport,
    private onClose: () => void = () => {}
  ) {}

  static inProcess(server: NfsServer): NfsRpcClient {
    return new NfsRpcClient(async (record) => {
      const reply = await server.handle(record);
      if (!reply) throw new Error("NFS server returned null reply");
      return reply;
    });
  }

  static connect(port: number, host = "127.0.0.1"): Promise<NfsRpcClient> {
    return new Promise((resolve, reject) => {
      const sock: Socket = connect(port, host);
      let connected = false;
      let closed = false;
      let pending: Buffer = Buffer.alloc(0);
      let fragments: Buffer[] = [];
      const inflight = new Map<number, { resolve: (b: Uint8Array) => void; reject: (e: Error) => void }>();

      const failAll = (err: Error) => {
        closed = true;
        for (const p of inflight.values()) p.reject(err);
        inflight.clear();
      };

      sock.once("connect", () => {
        connected = true;
        sock.setNoDelay(true);
        const client = new NfsRpcClient(
          (record) => {
            if (closed || sock.destroyed) {
              return Promise.reject(new Error("RPC TCP connection is closed"));
            }
            const xid = new DataView(record.buffer, record.byteOffset, 4).getUint32(0);
            return new Promise<Uint8Array>((res, rej) => {
              inflight.set(xid, { resolve: res, reject: rej });
              const head = Buffer.alloc(4);
              head.writeUInt32BE((0x80000000 | record.length) >>> 0);
              sock.write(Buffer.concat([head, record]));
            });
          },
          () => {
            closed = true;
            sock.destroy();
          }
        );
        resolve(client);
      });

      sock.on("data", (chunk: Buffer) => {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= 4) {
          const header = pending.readUInt32BE(0);
          const len = header & 0x7fffffff;
          if (pending.length < 4 + len) break;
          fragments.push(pending.subarray(4, 4 + len));
          pending = pending.subarray(4 + len);
          if (header & 0x80000000) {
            const record = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
            fragments = [];
            if (record.length >= 4) {
              const xid = record.readUInt32BE(0);
              const waiter = inflight.get(xid);
              if (waiter) {
                inflight.delete(xid);
                waiter.resolve(new Uint8Array(record));
              }
            }
          }
        }
      });

      sock.on("error", (err) => {
        if (!connected) reject(err);
        else failAll(err);
      });

      sock.on("close", () => {
        if (!connected) reject(new Error(`RPC connection to ${host}:${port} closed before connect`));
        else failAll(new Error("RPC TCP connection closed"));
      });
    });
  }

  close(): void {
    this.onClose();
  }

  /** Run one call; return a reader positioned at the procedure's result body. */
  async rpc(prog: number, proc: number, args: (w: XdrWriter) => void = () => {}): Promise<XdrReader> {
    const xid = this.nextXid++;
    const reply = await this.send(buildRpcCall(xid, prog, proc, args));
    const r = new XdrReader(reply);
    assertEq(r.u32(), xid, "RPC xid");
    assertEq(r.u32(), 1, "RPC message type (REPLY)");
    assertEq(r.u32(), 0, "RPC reply status (MSG_ACCEPTED)");
    r.u32();
    r.opaque(); // verifier
    assertEq(r.u32(), 0, "RPC accept status (SUCCESS)");
    return r;
  }

  async mnt(path = "/"): Promise<Uint8Array> {
    const r = await this.rpc(PROG_MOUNT, 1, (w) => w.string(path));
    assertEq(r.u32(), 0, `MNT ${path}`);
    return r.opaque();
  }

  async lookup(dir: Uint8Array, name: string): Promise<{ status: number; fh: Uint8Array | null }> {
    const r = await this.rpc(PROG_NFS, 3, (w) => w.opaque(dir).string(name));
    const status = r.u32();
    return { status, fh: status === 0 ? r.opaque() : null };
  }

  async setattrSize(fh: Uint8Array, size: number): Promise<number> {
    const r = await this.rpc(PROG_NFS, 2, (w) =>
      w.opaque(fh).u32(0).u32(0).u32(0).u32(1).u64(size).u32(0).u32(0).u32(0)
    );
    return r.u32();
  }

  async readAll(fh: Uint8Array): Promise<string> {
    const r = await this.rpc(PROG_NFS, 6, (w) => w.opaque(fh).u64(0).u32(1 << 20));
    assertEq(r.u32(), 0, "READ");
    if (r.bool()) skipFattr(r);
    r.u32();
    r.bool();
    return new TextDecoder().decode(r.opaque());
  }

  async readAt(fh: Uint8Array, offset: number, count: number): Promise<string> {
    const r = await this.rpc(PROG_NFS, 6, (w) => w.opaque(fh).u64(offset).u32(count));
    assertEq(r.u32(), 0, "READ");
    if (r.bool()) skipFattr(r);
    r.u32();
    r.bool();
    return new TextDecoder().decode(r.opaque());
  }

  async write(fh: Uint8Array, offset: number, data: string): Promise<void> {
    const bytes = enc(data);
    const r = await this.rpc(PROG_NFS, 7, (w) => w.opaque(fh).u64(offset).u32(bytes.length).u32(0).opaque(bytes));
    assertEq(r.u32(), 0, "WRITE");
  }

  /** A WRITE with the given stable_how; returns the status and the committed level. */
  async stableWrite(fh: Uint8Array, data: string, stable: number): Promise<{ status: number; committed?: number }> {
    const bytes = enc(data);
    const r = await this.rpc(PROG_NFS, 7, (w) => w.opaque(fh).u64(0).u32(bytes.length).u32(stable).opaque(bytes));
    const status = r.u32();
    r.bool(); // pre_op_attr: none
    if (r.bool()) skipFattr(r);
    if (status !== 0) return { status };
    r.u32(); // count
    return { status, committed: r.u32() };
  }

  async commit(fh: Uint8Array): Promise<number> {
    const r = await this.rpc(PROG_NFS, 21, (w) => w.opaque(fh).u64(0).u32(0));
    return r.u32();
  }

  /** `size` sets sattr3.size, as a client does for open(O_CREAT | O_TRUNC). */
  async create(dir: Uint8Array, name: string, mode = 0, size?: number): Promise<{ status: number; fh: Uint8Array | null }> {
    const r = await this.rpc(PROG_NFS, 8, (w) => {
      w.opaque(dir).string(name).u32(mode);
      if (mode === 2) return void w.fixed(new Uint8Array(8));
      w.u32(0).u32(0).u32(0); // mode, uid, gid: not set
      if (size === undefined) w.u32(0);
      else w.u32(1).u64(size);
      w.u32(0).u32(0); // atime, mtime: not set
    });
    const status = r.u32();
    if (status !== 0) return { status, fh: null };
    r.bool();
    return { status, fh: r.opaque() };
  }

  async mkdir(dir: Uint8Array, name: string): Promise<{ status: number; fh: Uint8Array | null }> {
    const r = await this.rpc(PROG_NFS, 9, (w) =>
      w.opaque(dir).string(name).u32(0).u32(0).u32(0).u32(0).u32(0).u32(0)
    );
    const status = r.u32();
    if (status !== 0) return { status, fh: null };
    r.bool();
    return { status, fh: r.opaque() };
  }

  async remove(dir: Uint8Array, name: string): Promise<number> {
    const r = await this.rpc(PROG_NFS, 12, (w) => w.opaque(dir).string(name));
    return r.u32();
  }

  async rmdir(dir: Uint8Array, name: string): Promise<number> {
    const r = await this.rpc(PROG_NFS, 13, (w) => w.opaque(dir).string(name));
    return r.u32();
  }

  async rename(fromDir: Uint8Array, fromName: string, toDir: Uint8Array, toName: string): Promise<number> {
    const r = await this.rpc(PROG_NFS, 14, (w) => w.opaque(fromDir).string(fromName).opaque(toDir).string(toName));
    return r.u32();
  }

  async readdirNames(dir: Uint8Array): Promise<string[]> {
    const r = await this.rpc(PROG_NFS, 17, (w) =>
      w.opaque(dir).u64(0).fixed(new Uint8Array(8)).u32(8192).u32(65536)
    );
    assertEq(r.u32(), 0, "READDIRPLUS");
    if (r.bool()) skipFattr(r);
    r.fixed(8);
    const names: string[] = [];
    while (r.bool()) {
      r.u64();
      names.push(r.string());
      r.u64();
      if (r.bool()) skipFattr(r);
      if (r.bool()) r.opaque();
    }
    assertEq(r.bool(), true, "READDIRPLUS eof");
    return names;
  }
}
