// DriveApi backed by the agent-fs HTTP API (local daemon or hosted).

import type { ApiClient } from "../api-client.js";
import {
  ConflictError,
  FsError,
  NFS3ERR_ACCES,
  NFS3ERR_IO,
  NFS3ERR_JUKEBOX,
  NFS3ERR_NOENT,
  type DriveApi,
  type DriveEntry,
} from "./vfs.js";

/**
 * The Mac gives up on a call that gets no reply for 30 s (`soft` in mountNfsOptions), so answer well before
 * that. After "try later" it asks again in 4, 8 and 16 s: together that is longer than the 60 s of the limit.
 */
const RATE_LIMIT_WAIT_MS = 10_000;

function isRateLimited(err: unknown): boolean {
  const e = err as { code?: string; status?: number } | null | undefined;
  return e?.status === 429 || e?.code === "RATE_LIMITED";
}

/**
 * A copy or a search of a large folder can go over the rate limit of the API. The API refuses such
 * a call before it runs it, so wait and send it again: an I/O error would stop the copy.
 */
async function withinRateLimit<T>(fn: () => Promise<T>): Promise<T> {
  const end = Date.now() + RATE_LIMIT_WAIT_MS;
  for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimited(err) || Date.now() + delay > end) throw err;
      await Bun.sleep(delay);
    }
  }
}

export function toFsError(err: unknown): FsError {
  if (err instanceof FsError) return err;
  const e = err as { code?: string; status?: number; message?: string } | null | undefined;
  const msg = e?.message ?? String(err);
  // Before the regexes: the message of a version conflict can match one of them.
  if (e?.code === "EDIT_CONFLICT") return new ConflictError(msg);
  // Only "this file is gone" is NOENT: it reads as version 0 and makes a handle stale. A drive,
  // an org or a route that is not found, or a proxy page, must not look like a missing file.
  if (/^file (or folder )?not found/i.test(msg)) return new FsError(NFS3ERR_NOENT, msg);
  if (isRateLimited(err)) return new FsError(NFS3ERR_JUKEBOX, msg);
  if (e?.status === 403 || e?.code === "PERMISSION_DENIED" ||
      /permission|forbidden|not allowed|unauthori[sz]ed|read-only|viewer/i.test(msg)) {
    return new FsError(NFS3ERR_ACCES, msg);
  }
  return new FsError(NFS3ERR_IO, msg);
}

async function wrap<T>(fn: () => Promise<T>, wait = true): Promise<T> {
  try {
    return await (wait ? withinRateLimit(fn) : fn());
  } catch (err) {
    throw toFsError(err);
  }
}

export function agentFsDriveApi(client: ApiClient, orgId: string, driveId: string): DriveApi {
  return {
    async list(path) {
      try {
        const res = await withinRateLimit(() => client.callOp(orgId, "ls", { driveId, path }));
        return (res.entries ?? []).map(
          (e: any): DriveEntry => ({
            name: e.name,
            type: e.type === "directory" ? "directory" : "file",
            size: e.size ?? 0,
            mtimeMs: e.modifiedAt ? Date.parse(e.modifiedAt) || 0 : 0,
          })
        );
      } catch (err) {
        const fsErr = toFsError(err);
        if (fsErr.status === NFS3ERR_NOENT) return [];
        throw fsErr;
      }
    },
    read: (path, early) =>
      wrap(async () => {
        const res = await client.getRaw(orgId, driveId, path);
        return {
          bytes: res.bytes,
          version: res.version ?? 0,
          contentHash: res.contentHash,
        };
      }, !early),
    write: (path, bytes, baseVersion) =>
      wrap(async () => {
        const res = await client.putRaw(orgId, driveId, path, bytes, {
          ifMatch: baseVersion,
          message: "Saved from agent-fs mount",
        });
        return res.version;
      }),
    remove: (path) => wrap(() => client.callOp(orgId, "rm", { driveId, path })),
    move: (from, to, expectedVersion) =>
      wrap(async () => (await client.callOp(orgId, "mv", { driveId, from, to, expectedVersion })).version),
    async version(path) {
      try {
        const res = await withinRateLimit(() => client.callOp(orgId, "stat", { driveId, path }));
        return typeof res.currentVersion === "number" ? res.currentVersion : 0;
      } catch (err) {
        const fsErr = toFsError(err);
        if (fsErr.status === NFS3ERR_NOENT) return 0;
        throw fsErr;
      }
    },
  };
}
