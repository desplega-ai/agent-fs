// IPC server for the FUSE helper.
//
// Wire format: 4-byte big-endian u32 length prefix + msgpack body.
// Each request/response carries the same `request_id` so the helper can
// multiplex calls over a single socket. Concurrency is unbounded — Bun's
// scheduler handles it; the heavy DB/S3 work is the actual bottleneck.
//
// Handlers live in `./handlers.ts` and are typed against the `IpcContext`
// the daemon passes in (db, s3, embeddingProvider, apiKey resolver).

import { unlinkSync, existsSync, chmodSync } from "node:fs";
import { Packr, Unpackr } from "msgpackr";
import type { Socket } from "bun";
import type { IpcContext } from "./handlers.js";
import { dispatchIpc } from "./handlers.js";

/** Maximum frame body size (matches the helper's reader cap). */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** Wire envelope: `{ id, body }`. The helper mirrors `id` back on responses. */
export interface Envelope {
  id: number;
  body: unknown;
}

// Use named encoding so {op: "..."} keys round-trip cleanly with the helper's
// serde tagged enum (rmp-serde `to_vec_named` / `from_slice`).
// useRecords: false keeps the wire format as plain msgpack maps/arrays —
// msgpackr's default "records" mode is non-standard and breaks rmp-serde.
const packr = new Packr({ useRecords: false });
const unpackr = new Unpackr({ useRecords: false });

interface ConnState {
  /** Received bytes that do not make a complete frame yet. */
  chunks: Buffer[];
  received: number;
  /** Bytes to collect before the next frame is complete. */
  needed: number;
  /** Response frames that the socket has not taken yet, oldest first. */
  out: Buffer[];
}

/**
 * Start the IPC listener on a Unix socket.
 *
 * Returns a handle with `stop()` to shut down + remove the socket file.
 * On startup, stale sockets are removed if no PID still owns them.
 */
export function startIpcServer(
  socketPath: string,
  ctx: IpcContext
): { stop: () => void; socketPath: string } {
  // Belt-and-suspenders cleanup of stale socket files. Caller (daemon.ts)
  // already does the alive-pid check; this just unlinks if the path exists.
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath);
    } catch {
      /* ignore */
    }
  }

  const server = Bun.listen<ConnState>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = { chunks: [], received: 0, needed: 4, out: [] };
      },
      data(socket, chunk) {
        const state = socket.data;
        state.chunks.push(chunk);
        state.received += chunk.length;
        // Join once per frame: a join per chunk copies a large write again for each 64 KB of it.
        if (state.received >= state.needed) drainFrames(socket, ctx);
      },
      drain(socket) {
        flushOut(socket);
      },
      close(socket) {
        socket.data.chunks = [];
        socket.data.out = [];
      },
      error(_socket, err) {
        console.error("[agent-fs ipc] socket error:", err);
      },
    },
  });

  // Tighten perms — same-UID only.
  try {
    chmodSync(socketPath, 0o600);
  } catch {
    /* ignore */
  }

  return {
    socketPath,
    stop: () => {
      server.stop(true);
      try {
        unlinkSync(socketPath);
      } catch {
        /* ignore */
      }
    },
  };
}

function drainFrames(socket: Socket<ConnState>, ctx: IpcContext): void {
  const state = socket.data;
  let buf = Buffer.concat(state.chunks);
  while (buf.length >= 4) {
    const len = buf.readUInt32BE(0);
    if (len === 0 || len > MAX_FRAME_BYTES) {
      console.error(`[agent-fs ipc] implausible frame length ${len}; closing`);
      socket.end();
      return;
    }
    if (buf.length < 4 + len) break;
    const body = buf.subarray(4, 4 + len);
    buf = buf.subarray(4 + len);

    let env: Envelope;
    try {
      env = unpackr.unpack(body) as Envelope;
    } catch (err) {
      console.error("[agent-fs ipc] decode failed:", err);
      socket.end();
      return;
    }

    // Run the handler concurrently — don't block the drain loop on slow ops.
    // Errors are caught inside dispatchIpc and wrapped as Response::Error.
    void handleEnvelope(socket, ctx, env);
  }
  state.chunks = [buf];
  state.received = buf.length;
  state.needed = buf.length < 4 ? 4 : 4 + buf.readUInt32BE(0);
}

/** Bun does not buffer: `write` takes what fits in the socket, and `drain` fires when there is room again. */
function flushOut(socket: Socket<ConnState>): void {
  const { out } = socket.data;
  while (out.length > 0) {
    const written = socket.write(out[0]);
    if (written < out[0].length) {
      if (written > 0) out[0] = out[0].subarray(written);
      return;
    }
    out.shift();
  }
}

async function handleEnvelope(
  socket: Socket<ConnState>,
  ctx: IpcContext,
  env: Envelope
): Promise<void> {
  let respBody: unknown;
  try {
    respBody = await dispatchIpc(ctx, env.body);
  } catch (err: any) {
    // Last-resort guard — handlers themselves should produce a structured
    // Error response. If they throw, we surface as a generic IPC error.
    respBody = {
      Error: {
        http_status: 0,
        code: null,
        message: String(err?.message ?? err),
      },
    };
  }
  const respEnv: Envelope = { id: env.id, body: respBody };
  const buf = packr.pack(respEnv);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(buf.length, 0);
  // The queue keeps frames whole and in order when handlers finish concurrently.
  socket.data.out.push(lenBuf, buf as unknown as Buffer);
  flushOut(socket);
}
