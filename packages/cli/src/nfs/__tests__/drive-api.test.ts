import { describe, expect, test } from "bun:test";
import type { ApiClient } from "../../api-client.js";
import { ApiHeadersError } from "../../lib/api-headers.js";
import { agentFsDriveApi, toFsError } from "../drive-api.js";
import { ConflictError, FsError, NFS3ERR_ACCES, NFS3ERR_IO, NFS3ERR_JUKEBOX, NFS3ERR_NOENT } from "../vfs.js";

function makeFakeClient(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    callOp: async () => {
      throw new Error("unexpected callOp");
    },
    getRaw: async () => {
      throw new Error("unexpected getRaw");
    },
    putRaw: async () => {
      throw new Error("unexpected putRaw");
    },
    ...overrides,
  } as unknown as ApiClient;
}

describe("agentFsDriveApi", () => {
  test("write passes ifMatch (including 0) to putRaw and returns the new version", async () => {
    const calls: Array<{ orgId: string; driveId: string; path: string; bytes: Uint8Array; opts: any }> = [];
    let nextVersion = 4;
    const client = makeFakeClient({
      putRaw: async (orgId, driveId, path, bytes, opts) => {
        calls.push({ orgId, driveId, path, bytes, opts });
        return {
          version: nextVersion++,
          path,
          deduped: false,
          contentHash: "abc",
          size: bytes.length,
        };
      },
    });
    const api = agentFsDriveApi(client, "org-1", "drive-1");
    const payload = new TextEncoder().encode("hello");

    expect(await api.write("/a.md", payload, 3)).toBe(4);
    expect(await api.write("/new.md", payload, 0)).toBe(5);
    expect(calls[0]).toEqual({
      orgId: "org-1",
      driveId: "drive-1",
      path: "/a.md",
      bytes: payload,
      opts: { ifMatch: 3, message: "Saved from agent-fs mount" },
    });
    expect(calls[1].opts).toEqual({ ifMatch: 0, message: "Saved from agent-fs mount" });
  });

  test("409 / EDIT_CONFLICT from putRaw becomes ConflictError before regex matching", async () => {
    const client = makeFakeClient({
      putRaw: async () => {
        // Message deliberately contains "not found" to prove EDIT_CONFLICT/409 wins over regexes.
        throw Object.assign(new Error("Expected version 1, file not found at that version"), {
          code: "EDIT_CONFLICT",
          status: 409,
        });
      },
    });
    const api = agentFsDriveApi(client, "org-1", "drive-1");
    await expect(api.write("/a.md", new Uint8Array(1), 1)).rejects.toBeInstanceOf(ConflictError);

    // A 409 with no EDIT_CONFLICT code (a proxy page) is not a version conflict.
    const statusOnly = Object.assign(new Error("Unexpected response from daemon (409)"), { status: 409 });
    expect(toFsError(statusOnly)).not.toBeInstanceOf(ConflictError);

    expect(toFsError(new Error("File not found"))).toEqual(new FsError(NFS3ERR_NOENT, "File not found"));
    expect(toFsError(new Error("Permission denied"))).toEqual(new FsError(NFS3ERR_ACCES, "Permission denied"));
    expect(toFsError(new Error("boom"))).toEqual(new FsError(NFS3ERR_IO, "boom"));
    // "The drive is gone" or a proxy page is not "this file is gone": that would read as version 0.
    expect(toFsError(new Error("Drive not found: d1")).status).toBe(NFS3ERR_IO);
    expect(toFsError(new Error("Unexpected response from daemon (404): 404 Not Found")).status).toBe(NFS3ERR_IO);
    expect(toFsError(new Error("File not found: /a.md")).status).toBe(NFS3ERR_NOENT);
    expect(toFsError(new Error("File or folder not found: /dir")).status).toBe(NFS3ERR_NOENT);
    expect(toFsError(new Error("Route not found")).status).toBe(NFS3ERR_IO);
  });

  test("safe API errors preserve missing files, access failures, and conflicts", () => {
    expect(toFsError(new ApiHeadersError("File not found: /missing", 404, "NOT_FOUND")).status)
      .toBe(NFS3ERR_NOENT);
    expect(toFsError(new ApiHeadersError("Drive not found: d1", 404, "NOT_FOUND")).status)
      .toBe(NFS3ERR_IO);
    expect(toFsError(new ApiHeadersError("Agent FS API request failed (HTTP 404)", 404)).status)
      .toBe(NFS3ERR_IO);
    expect(toFsError(new ApiHeadersError("Agent FS API request failed (HTTP 403)", 403)).status)
      .toBe(NFS3ERR_ACCES);
    expect(toFsError(new ApiHeadersError("Expected version 2 but file is at version 3", 409, "EDIT_CONFLICT")))
      .toBeInstanceOf(ConflictError);
  });

  test("read returns bytes, version, and contentHash from getRaw", async () => {
    const body = new TextEncoder().encode("data");
    const client = makeFakeClient({
      getRaw: async (_org, _drive, path) => ({
        bytes: body,
        contentType: "text/plain",
        version: path === "/legacy.md" ? null : 7,
        contentHash: path === "/legacy.md" ? null : "deadbeef",
      }),
    });
    const api = agentFsDriveApi(client, "org-1", "drive-1");
    expect(await api.read("/a.md")).toEqual({ bytes: body, version: 7, contentHash: "deadbeef" });
    expect(await api.read("/legacy.md")).toEqual({ bytes: body, version: 0, contentHash: null });
  });

  test("version uses the stat op and returns 0 when the file does not exist", async () => {
    const ops: Array<{ op: string; params: any }> = [];
    const client = makeFakeClient({
      callOp: async (_org, op, params) => {
        ops.push({ op, params });
        if (params.path === "/missing.md") throw Object.assign(new Error("File not found"), { code: "NOT_FOUND", status: 404 });
        if (params.path === "/unversioned.md") return { path: params.path, size: 1 };
        return { path: params.path, currentVersion: 5 };
      },
    });
    const api = agentFsDriveApi(client, "org-1", "drive-1");
    expect(await api.version("/a.md")).toBe(5);
    expect(await api.version("/missing.md")).toBe(0);
    expect(await api.version("/unversioned.md")).toBe(0);
    expect(ops[0]).toEqual({ op: "stat", params: { driveId: "drive-1", path: "/a.md" } });
  });

  test("move returns the target version from the mv op", async () => {
    const client = makeFakeClient({
      callOp: async (_org, op, params) => {
        expect(op).toBe("mv");
        expect(params).toEqual({ driveId: "drive-1", from: "/tmp.md", to: "/a.md" });
        return { from: "/tmp.md", to: "/a.md", version: 9 };
      },
    });
    const api = agentFsDriveApi(client, "org-1", "drive-1");
    expect(await api.move("/tmp.md", "/a.md")).toBe(9);
  });

  test("move passes the expected source version to the mv op, and a conflict becomes ConflictError", async () => {
    const seen: any[] = [];
    const client = makeFakeClient({
      callOp: async (_org, _op, params) => {
        seen.push(params);
        throw Object.assign(new Error("Expected version 3 but file is at version 4"), { code: "EDIT_CONFLICT", status: 409 });
      },
    });
    const api = agentFsDriveApi(client, "org-1", "drive-1");
    await expect(api.move("/a.md", "/b.md", 3)).rejects.toBeInstanceOf(ConflictError);
    expect(seen).toEqual([{ driveId: "drive-1", from: "/a.md", to: "/b.md", expectedVersion: 3 }]);
  });

  test("a call over the rate limit waits and goes again, with the same arguments", async () => {
    const limited = () => Object.assign(new Error("Too many requests"), { code: "RATE_LIMITED", status: 429 });
    const calls: string[] = [];
    const refuseOnce = (name: string) => {
      calls.push(name);
      if (calls.filter((c) => c === name).length === 1) throw limited();
    };
    const client = makeFakeClient({
      callOp: async (_org, op) => (refuseOnce(op), op === "stat" ? { currentVersion: 3 } : op === "mv" ? { version: 4 } : { entries: [] }),
      getRaw: async () => (refuseOnce("get"), { bytes: new Uint8Array(1), contentType: null, version: 2, contentHash: null }),
      putRaw: async (_org, _drive, path, bytes, opts) => (refuseOnce(`put ${opts?.ifMatch}`), { version: 5, path, deduped: false, contentHash: null, size: bytes.length }),
    });
    const api = agentFsDriveApi(client, "org-1", "drive-1");
    const results = await Promise.all([api.list("/"), api.read("/a.md"), api.write("/a.md", new Uint8Array(1), 4), api.move("/a.md", "/b.md"), api.version("/a.md"), api.remove("/a.md")]);
    expect(results.slice(1, 5)).toEqual([{ bytes: new Uint8Array(1), version: 2, contentHash: null }, 5, 4, 3]);
    expect([...calls].sort()).toEqual(["get", "get", "ls", "ls", "mv", "mv", "put 4", "put 4", "rm", "rm", "stat", "stat"]);
  });

  test("an early read over the rate limit fails at once: no READ waits for it, and other clients need the calls", async () => {
    let calls = 0;
    const client = makeFakeClient({
      getRaw: async () => {
        calls++;
        throw Object.assign(new Error("Too many requests"), { code: "RATE_LIMITED", status: 429 });
      },
    });
    await expect(agentFsDriveApi(client, "org-1", "drive-1").read("/a.md", true)).rejects.toMatchObject({ status: NFS3ERR_JUKEBOX });
    expect(calls).toBe(1);
  });

  test("a rate limit that does not end is 'try later' for the Mac, not an I/O error", () => {
    expect(toFsError(Object.assign(new Error("Too many requests"), { code: "RATE_LIMITED", status: 429 })).status).toBe(NFS3ERR_JUKEBOX);
    expect(toFsError(new ApiHeadersError("Agent FS API request failed (HTTP 429)", 429)).status).toBe(NFS3ERR_JUKEBOX);
  });
});
