// DriveApi backed by the agent-fs HTTP API (local daemon or hosted).

import type { ApiClient } from "../api-client.js";
import {
  ConflictError,
  FsError,
  NFS3ERR_ACCES,
  NFS3ERR_IO,
  NFS3ERR_NOENT,
  type DriveApi,
  type DriveEntry,
} from "./vfs.js";

export function toFsError(err: unknown): FsError {
  if (err instanceof FsError) return err;
  const e = err as { code?: string; message?: string } | null | undefined;
  const msg = e?.message ?? String(err);
  // Before the regexes: the message of a version conflict can match one of them.
  if (e?.code === "EDIT_CONFLICT") return new ConflictError(msg);
  // Not "this file is gone": the drive, the org or the user is gone, or a proxy answered. A missing
  // file reads as version 0 and makes a handle stale, so these must not look like one.
  if (/^(drive|org|user|api key) not found|^no default drive|^unexpected response/i.test(msg)) return new FsError(NFS3ERR_IO, msg);
  if (/not found|does not exist/i.test(msg)) return new FsError(NFS3ERR_NOENT, msg);
  if (/permission|forbidden|not allowed|unauthori[sz]ed|read-only|viewer/i.test(msg)) {
    return new FsError(NFS3ERR_ACCES, msg);
  }
  return new FsError(NFS3ERR_IO, msg);
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toFsError(err);
  }
}

export function agentFsDriveApi(client: ApiClient, orgId: string, driveId: string): DriveApi {
  return {
    async list(path) {
      try {
        const res = await client.callOp(orgId, "ls", { driveId, path });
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
    read: (path) =>
      wrap(async () => {
        const res = await client.getRaw(orgId, driveId, path);
        return {
          bytes: res.bytes,
          version: res.version ?? 0,
          contentHash: res.contentHash,
        };
      }),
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
        const res = await client.callOp(orgId, "stat", { driveId, path });
        return typeof res.currentVersion === "number" ? res.currentVersion : 0;
      } catch (err) {
        const fsErr = toFsError(err);
        if (fsErr.status === NFS3ERR_NOENT) return 0;
        throw fsErr;
      }
    },
  };
}
