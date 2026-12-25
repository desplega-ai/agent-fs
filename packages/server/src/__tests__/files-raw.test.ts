import { describe, test, expect, beforeAll } from "bun:test";
import { createHash } from "node:crypto";
import { createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { createUser, getS3Key, setDriveMember } from "../../../core/src/index.js";
import { createApp } from "../app.js";

let app: ReturnType<typeof createApp>;
let apiKey: string;
let orgId: string;
let driveId: string;
let viewerKey: string;
let editorKey: string;
let s3: MockS3Client;

beforeAll(async () => {
  const db = createTestDb();
  s3 = new MockS3Client();
  app = createApp(db, s3 as any);

  // Register a user (auth is shared across these tests). Registration makes
  // this user the drive's admin (creator gets an explicit admin member row).
  const reg = await app.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "raw-test@example.com" }),
  });
  const body = await reg.json();
  apiKey = body.apiKey;
  orgId = body.orgId;

  // Pull the default drive id from /auth/me — we'll need it for the
  // file routes which take a driveId path param explicitly.
  const me = await app.request("/auth/me", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const meBody = await me.json();
  driveId = meBody.defaultDriveId;

  // Secondary users with explicit drive roles for the RBAC tests below.
  const viewer = await createUser(db, { email: "raw-viewer@example.com" });
  viewerKey = viewer.apiKey;
  await setDriveMember(db, { driveId, userId: viewer.user.id, role: "viewer" });

  const editor = await createUser(db, { email: "raw-editor@example.com" });
  editorKey = editor.apiKey;
  await setDriveMember(db, { driveId, userId: editor.user.id, role: "editor" });
});

function authedFetch(path: string, opts?: RequestInit) {
  const headers = new Headers(opts?.headers);
  headers.set("Authorization", `Bearer ${apiKey}`);
  return app.request(path, { ...opts, headers });
}

function fetchAs(key: string, path: string, opts?: RequestInit) {
  const headers = new Headers(opts?.headers);
  headers.set("Authorization", `Bearer ${key}`);
  return app.request(path, { ...opts, headers });
}

describe("GET /raw — head metadata headers", () => {
  test("returns ETag, X-Agent-FS-Version, X-Agent-FS-Content-Hash, Last-Modified", async () => {
    // Seed v1 via the JSON op route.
    const writeRes = await authedFetch(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        op: "write",
        path: "/raw-headers.txt",
        content: "hello",
      }),
    });
    expect(writeRes.status).toBe(200);

    const getRes = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-headers.txt/raw`
    );
    expect(getRes.status).toBe(200);

    expect(getRes.headers.get("ETag")).toBe(`"1"`);
    expect(getRes.headers.get("X-Agent-FS-Version")).toBe("1");
    const hash = getRes.headers.get("X-Agent-FS-Content-Hash");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(getRes.headers.get("Last-Modified")).toBeTruthy();
  });

  test("returns bytes for a deeply nested path", async () => {
    const path = "/docs/gtm/outreach-queue/queue-ceos.csv";
    const content = "name,company\nAda,Analytical Engines\n";
    const writeRes = await authedFetch(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "write", path, content }),
    });
    expect(writeRes.status).toBe(200);

    const getRes = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/docs/gtm/outreach-queue/queue-ceos.csv/raw`
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe(content);
  });

  test("returns structured NOT_FOUND for a deeply nested missing path", async () => {
    const getRes = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/docs/gtm/outreach-queue/missing.csv/raw`
    );
    expect(getRes.status).toBe(404);
    expect(getRes.headers.get("Content-Type")).toContain("application/json");
    expect(await getRes.json()).toEqual({
      error: "NOT_FOUND",
      message: "File not found: /docs/gtm/outreach-queue/missing.csv",
    });
  });
});

describe("GET /raw — which part of the URL is the path", () => {
  const get = (rest: string) => authedFetch(`/orgs/${orgId}/drives/${driveId}/files/${rest}`);

  test("folders named files and raw belong to the path", async () => {
    expect((await (await get("files/a/raw/files/b/raw")).json()).message).toBe("File not found: /files/a/raw/files/b");
    expect((await (await get("raw/raw")).json()).message).toBe("File not found: /raw");
  });

  test("a URL without a path or without /raw is refused", async () => {
    for (const rest of ["raw", "a.txt", "a.txt/raw/", "a.txt/rawx"]) {
      const res = await get(rest);
      expect(res.status, rest).toBe(400);
      expect((await res.json()).message, rest).toBe("Invalid file path");
    }
  });

  test("a long repeated path costs linear time", async () => {
    const started = performance.now();
    expect((await get("files/".repeat(20_000))).status).toBe(400);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("GET /raw — byte ranges", () => {
  const url = () => `/orgs/${orgId}/drives/${driveId}/files/ranged.txt/raw`;
  const ranged = (range: string) => authedFetch(url(), { headers: { Range: range } });

  beforeAll(async () => {
    const res = await authedFetch(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "write", path: "/ranged.txt", content: "0123456789" }),
    });
    expect(res.status).toBe(200);
  });

  test("no Range: 200, the whole file, and Accept-Ranges", async () => {
    const res = await authedFetch(url());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("0123456789");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Range")).toBeNull();
  });

  test("closed, open-ended and suffix ranges: 206 with the version headers kept", async () => {
    for (const [range, bytes, body] of [
      ["bytes=2-5", "2-5", "2345"],
      ["bytes=7-", "7-9", "789"],
      ["bytes=-3", "7-9", "789"],
    ]) {
      const res = await ranged(range);
      expect(res.status, range).toBe(206);
      expect(await res.text(), range).toBe(body);
      expect(res.headers.get("Content-Range"), range).toBe(`bytes ${bytes}/10`);
      expect(res.headers.get("Content-Length"), range).toBe(String(body.length));
      expect(res.headers.get("ETag"), range).toBe(`"1"`);
      expect(res.headers.get("X-Agent-FS-Version"), range).toBe("1");
      expect(res.headers.get("X-Agent-FS-Content-Hash"), range).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("a range outside the file is 416 with the total size", async () => {
    const res = await ranged("bytes=10-");
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */10");
  });

  test("a file that shrinks between the size check and the read is re-read against its new size", async () => {
    const write = async (content: string) => {
      const res = await authedFetch(`/orgs/${orgId}/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "write", path: "/shrink.txt", content }),
      });
      expect(res.status).toBe(200);
    };
    const original = s3.getObject.bind(s3);
    const readThenShrinkTo = async (next: string, range: string) => {
      await write("0123456789");
      const reads: unknown[] = [];
      s3.getObject = async (...args: Parameters<typeof original>) => {
        reads.push(args[2]?.range ?? "whole");
        // Storage only: an op write could read through this wrapper too.
        if (reads.length === 1) await s3.putObject(getS3Key(orgId, driveId, "/shrink.txt"), next);
        return original(...args);
      };
      try {
        return { res: await authedFetch(`/orgs/${orgId}/drives/${driveId}/files/shrink.txt/raw`, { headers: { Range: range } }), reads };
      } finally {
        s3.getObject = original;
      }
    };

    const gone = await readThenShrinkTo("abc", "bytes=8-");
    expect(gone.res.status).toBe(416);
    expect(gone.res.headers.get("Content-Range")).toBe("bytes */3");

    const short = await readThenShrinkTo("abcdefghi", "bytes=8-");
    expect(short.res.status).toBe(206);
    expect(await short.res.text()).toBe("i");
    expect(short.res.headers.get("Content-Range")).toBe("bytes 8-8/9");
    // The read names its own size (9), and byte 8 is all `bytes=8-` selects
    // in it: served from that read, no second one.
    expect(short.reads).toEqual([{ start: 8, end: 9 }]);
  });

  test("If-Range is never trusted: a stale or current validator gets the whole file", async () => {
    for (const content of ["abcdef", "123456"]) {
      const res = await authedFetch(`/orgs/${orgId}/ops`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "write", path: "/resume.txt", content }),
      });
      expect(res.status).toBe(200);
    }
    for (const ifRange of [`"1"`, `"2"`]) {
      const res = await authedFetch(`/orgs/${orgId}/drives/${driveId}/files/resume.txt/raw`, {
        headers: { Range: "bytes=3-", "If-Range": ifRange },
      });
      expect(res.status, ifRange).toBe(200);
      expect(await res.text(), ifRange).toBe("123456");
      expect(res.headers.get("Content-Range"), ifRange).toBeNull();
      expect(res.headers.get("ETag"), ifRange).toBe(`"2"`);
    }
  });

  test("a range on a missing file is the structured 404", async () => {
    const res = await authedFetch(`/orgs/${orgId}/drives/${driveId}/files/nope.txt/raw`, { headers: { Range: "bytes=0-1" } });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("NOT_FOUND");
  });
});

describe("GET /raw — a write during the read", () => {
  const url = () => `/orgs/${orgId}/drives/${driveId}/files/race.txt/raw`;
  const put = (body: string, headers: Record<string, string> = {}) =>
    authedFetch(url(), { method: "PUT", headers: { "Content-Type": "application/octet-stream", ...headers }, body });

  test.each<Record<string, string>>([{}, { Range: "bytes=0-99" }])("cannot be overwritten with the ETag of that read (%j)", async (headers) => {
    const before = (await put("one")).headers.get("ETag")!;
    const original = s3.getObject;
    s3.getObject = async (...args: Parameters<typeof original>) => {
      s3.getObject = original;
      const result = await original.apply(s3, args);
      expect((await put("two")).status).toBe(200);
      return result;
    };
    const read = await authedFetch(url(), { headers });
    expect(await read.text()).toBe("one");
    expect(read.headers.get("ETag")).toBe(before);

    expect((await put("edit of one", { "If-Match": before })).status).toBe(409);
    expect(await (await authedFetch(url())).text()).toBe("two");
  });
});

describe("PUT /raw — binary write path", () => {
  test("preserves arbitrary non-UTF-8 bytes", async () => {
    const bytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe,
    ]);
    const expectedHash = createHash("sha256").update(bytes).digest("hex");

    const put = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/nested/binary.png/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: bytes,
      }
    );
    expect(put.status).toBe(200);
    const putBody = await put.json();
    expect(putBody.size).toBe(bytes.byteLength);
    expect(putBody.contentHash).toBe(expectedHash);
    expect(put.headers.get("X-Agent-FS-Content-Hash")).toBe(expectedHash);

    const get = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/nested/binary.png/raw`
    );
    expect(get.status).toBe(200);
    expect(get.headers.get("Content-Type")).toBe("image/png");
    expect(get.headers.get("Content-Length")).toBe(String(bytes.byteLength));
    const out = new Uint8Array(await get.arrayBuffer());
    expect(Array.from(out)).toEqual(Array.from(bytes));
  });

  test("without If-Match creates v1, with matching If-Match: 1 creates v2", async () => {
    const v1 = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-put.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "v1 body",
      }
    );
    expect(v1.status).toBe(200);
    const v1Body = await v1.json();
    expect(v1Body.version).toBe(1);
    expect(v1Body.deduped).toBe(false);
    expect(v1.headers.get("X-Agent-FS-Version")).toBe("1");
    expect(v1.headers.get("X-Agent-FS-Deduped")).toBe("0");
    expect(v1.headers.get("X-Agent-FS-Content-Hash")).toMatch(/^[0-9a-f]{64}$/);
    expect(v1.headers.get("ETag")).toBe(`"1"`);

    const v2 = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-put.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-Match": "1",
        },
        body: "v2 body",
      }
    );
    expect(v2.status).toBe(200);
    const v2Body = await v2.json();
    expect(v2Body.version).toBe(2);
  });

  test("If-Match accepts quoted ETag value", async () => {
    await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-quoted.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "q1",
      }
    );
    const res = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-quoted.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-Match": `"1"`,
        },
        body: "q2",
      }
    );
    expect(res.status).toBe(200);
  });

  test("stale If-Match returns 409 EditConflict", async () => {
    // Seed v1.
    await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-stale.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "a",
      }
    );
    // Bump to v2.
    await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-stale.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-Match": "1",
        },
        body: "b",
      }
    );
    // Stale If-Match: 1 (head is now 2).
    const stale = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-stale.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-Match": "1",
        },
        body: "c",
      }
    );
    expect(stale.status).toBe(409);
    const body = await stale.json();
    expect(body.error).toBe("EDIT_CONFLICT");
    expect(body.path).toBe("/raw-stale.txt");
  });

  test("If-None-Match: * acts as create-only (expectedVersion: 0)", async () => {
    // First write succeeds.
    const v1 = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-create.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-None-Match": "*",
        },
        body: "first",
      }
    );
    expect(v1.status).toBe(200);

    // Repeating with If-None-Match: * after the file exists → 409.
    const dup = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-create.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-None-Match": "*",
        },
        body: "second",
      }
    );
    expect(dup.status).toBe(409);
  });

  test("identical body with If-Match returns deduped=1", async () => {
    await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-dedup.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "same bytes",
      }
    );
    const dup = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-dedup.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-Match": "1",
        },
        body: "same bytes",
      }
    );
    expect(dup.status).toBe(200);
    const body = await dup.json();
    expect(body.deduped).toBe(true);
    expect(body.version).toBe(1);
    expect(dup.headers.get("X-Agent-FS-Deduped")).toBe("1");
    expect(dup.headers.get("X-Agent-FS-Version")).toBe("1");
  });

  test("Content-Type: application/json returns 415", async () => {
    const res = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-json.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/x", content: "y" }),
      }
    );
    expect(res.status).toBe(415);
    const body = await res.json();
    expect(body.error).toBe("VALIDATION_ERROR");
  });

  test("non-integer If-Match returns 400", async () => {
    const res = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-badmatch.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-Match": "abc",
        },
        body: "x",
      }
    );
    expect(res.status).toBe(400);
  });
});

describe("raw RBAC — viewer vs editor vs admin", () => {
  test("viewer raw read but not raw write", async () => {
    // Seed the file as the drive admin (registered owner).
    const seed = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-rbac.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "rbac body",
      }
    );
    expect(seed.status).toBe(200);

    // Viewer can read the raw bytes.
    const read = await fetchAs(
      viewerKey,
      `/orgs/${orgId}/drives/${driveId}/files/raw-rbac.txt/raw`
    );
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("rbac body");

    // Viewer cannot overwrite an existing file.
    const overwrite = await fetchAs(
      viewerKey,
      `/orgs/${orgId}/drives/${driveId}/files/raw-rbac.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "viewer overwrite",
      }
    );
    expect(overwrite.status).toBe(403);
    const overwriteBody = await overwrite.json();
    expect(overwriteBody.error).toBe("PERMISSION_DENIED");

    // Viewer cannot create a new file either.
    const create = await fetchAs(
      viewerKey,
      `/orgs/${orgId}/drives/${driveId}/files/raw-rbac-new.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "viewer create",
      }
    );
    expect(create.status).toBe(403);

    // The denied writes must not have changed the file.
    const after = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-rbac.txt/raw`
    );
    expect(after.headers.get("X-Agent-FS-Version")).toBe("1");
    expect(await after.text()).toBe("rbac body");
  });

  test("editor and admin PUT /raw succeed", async () => {
    const v1 = await fetchAs(
      editorKey,
      `/orgs/${orgId}/drives/${driveId}/files/raw-rbac-editor.txt/raw`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: "editor v1",
      }
    );
    expect(v1.status).toBe(200);
    const v1Body = await v1.json();
    expect(v1Body.version).toBe(1);

    // Admin (registered owner) bumps it with optimistic concurrency intact.
    const v2 = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-rbac-editor.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "If-Match": "1",
        },
        body: "admin v2",
      }
    );
    expect(v2.status).toBe(200);
    const v2Body = await v2.json();
    expect(v2Body.version).toBe(2);
  });

  test("X-Agent-FS-Message round-trips a percent-encoded non-ASCII message when flagged", async () => {
    // Raw fetch Headers reject non-Latin-1 values outright, so encoding
    // clients (CLI api-client.ts, just-bash) percent-encode the message and
    // flag it with X-Agent-FS-Message-Encoding: percent. Confirm the server
    // decodes it back to the original text only when that flag is present.
    const original = "v2 — fix (café)";
    const put = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-message.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Agent-FS-Message": encodeURIComponent(original),
          "X-Agent-FS-Message-Encoding": "percent",
        },
        body: "content",
      }
    );
    expect(put.status).toBe(200);

    const log = await authedFetch(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "log", path: "/raw-message.txt" }),
    });
    expect(log.status).toBe(200);
    const logBody = await log.json();
    expect(logBody.versions[0].message).toBe(original);
  });

  test("X-Agent-FS-Message tolerates a plain ASCII message with a bare % when unflagged", async () => {
    // An unmigrated client sends the header raw, with no encoding flag.
    // The route must not attempt to decode it — it's trusted as a literal.
    const original = "50% done";
    const put = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-message-ascii.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Agent-FS-Message": original,
        },
        body: "content",
      }
    );
    expect(put.status).toBe(200);

    const log = await authedFetch(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "log", path: "/raw-message-ascii.txt" }),
    });
    const logBody = await log.json();
    expect(logBody.versions[0].message).toBe(original);
  });

  test("X-Agent-FS-Message preserves a literal percent-escape when unflagged", async () => {
    // Regression for unconditional decoding: "%20" is a *valid* percent
    // escape, so decodeURIComponent wouldn't throw on it — an unflagged
    // decode would silently turn a literal "release-%20-final" into
    // "release- -final" instead of leaving it alone.
    const original = "release-%20-final";
    const put = await authedFetch(
      `/orgs/${orgId}/drives/${driveId}/files/raw-message-literal-escape.txt/raw`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Agent-FS-Message": original,
        },
        body: "content",
      }
    );
    expect(put.status).toBe(200);

    const log = await authedFetch(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "log", path: "/raw-message-literal-escape.txt" }),
    });
    const logBody = await log.json();
    expect(logBody.versions[0].message).toBe(original);
  });
});
