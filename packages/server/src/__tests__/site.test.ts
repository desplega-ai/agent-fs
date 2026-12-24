import { describe, test, expect, beforeAll, afterAll, afterEach, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { LocalStorageAdapter } from "../../../core/src/storage/local-adapter.js";
import type { StorageAdapter } from "../../../core/src/storage/adapter.js";
import { generateShareToken } from "../../../core/src/ops/share.js";
import { createApp } from "../app.js";
import { SITE_MAX_OBJECT_BYTES } from "../routes/site.js";
import { HTML_LINK_TARGET } from "../share/html-link-target.js";

// One app per harness, and these tests make far more than the default limits
// a minute from a single "IP". The limiter has its own test below.
process.env.AGENT_FS_SHARE_RATE_LIMIT = "0";
process.env.AGENT_FS_SITE_RATE_LIMIT = "0";

interface Harness {
  app: ReturnType<typeof createApp>;
  db: ReturnType<typeof createTestDb>;
  s3: StorageAdapter;
  apiKey: string;
  orgId: string;
  driveId: string;
}

type Backend = { presigned: boolean } | { localRoot: string };

async function setup(backend: Backend = { presigned: true }): Promise<Harness> {
  const db = createTestDb();
  const s3: StorageAdapter = "localRoot" in backend
    ? new LocalStorageAdapter({ root: backend.localRoot })
    : new MockS3Client({ capabilities: { presignedUrls: backend.presigned } });
  const app = createApp(db, s3 as any);
  const email = `site-${Math.random().toString(36).slice(2)}@example.com`;
  const reg = await app.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  const { apiKey, orgId } = await reg.json();
  const me = await (await app.request("/auth/me", { headers: { Authorization: `Bearer ${apiKey}` } })).json();
  return { app, db, s3, apiKey, orgId, driveId: me.defaultDriveId };
}

function op(h: Harness, body: Record<string, unknown>) {
  return h.app.request(`/orgs/${h.orgId}/ops`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${h.apiKey}` },
    body: JSON.stringify(body),
  });
}

async function write(h: Harness, path: string, content: string) {
  const res = await op(h, { op: "write", path, content });
  expect(res.status).toBe(200);
}

interface Created {
  id: string; kind: string; url: string; sharePath: string; token: string; expiresIn: number | null; expiresAt: string | null; maxViews: number | null;
}

async function share(h: Harness, path: string, extra: Record<string, unknown> = {}): Promise<Created> {
  const res = await op(h, { op: "share-create", path, ...extra });
  expect(res.status).toBe(200);
  const body = await res.json();
  const token = (body.sharePath as string).replace(/^\/(share|site)\//, "").replace(/\/$/, "");
  return { ...body, token };
}

const get = (h: Harness, path: string, init?: RequestInit) => h.app.request(path, init);
const sqlite = (h: Harness) => (h.db as any).$client as import("bun:sqlite").Database;

/** The fixed security headers every /site response carries, whatever its status. */
function expectSiteHeaders(res: Response, what = `${res.status}`) {
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(csp, what).toBe(
    "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; frame-ancestors *"
  );
  expect(csp, what).not.toContain("allow-same-origin");
  expect(res.headers.get("referrer-policy"), what).toBe("no-referrer");
  expect(res.headers.get("x-content-type-options"), what).toBe("nosniff");
  expect(res.headers.get("x-robots-tag"), what).toBe("noindex");
  expect(res.headers.get("cache-control"), what).toBe("no-store");
  expect(res.headers.get("access-control-allow-origin"), what).toBe("*");
  expect(res.headers.get("x-frame-options"), what).toBeNull();
}

/** A site with an index, a nested folder, data and a page that is not in the folder. */
async function seed(h: Harness) {
  await write(h, "/site/index.html", '<!doctype html><img src="pic.png"><script>fetch("data.json")</script>');
  await write(h, "/site/data.json", '{"ok":true}');
  await write(h, "/site/app.js", "console.log(1)");
  await write(h, "/site/sub/index.html", "<p>sub index</p>");
  await write(h, "/site/noindex/readme.txt", "no index here");
  await write(h, "/site/lone/radar.html", "<p>radar</p>");
  await write(h, "/site/lone/chart.png", "fake-png");
  await write(h, "/site/multi/a.html", "<p>a</p>");
  await write(h, "/site/multi/<b>&.html", "<p>b</p>");
  await write(h, "/site/multi/deeper/x.txt", "x");
  await write(h, "/site/a b/c#d.txt", "spaced");
  await write(h, "/site/%2e%2e/other.txt", "literal dots folder");
  await write(h, "/other.txt", "SECRET-OUTSIDE");
  await write(h, "/site-other/x.txt", "SECRET-SIBLING");
}

// The mock S3 with and without presigned URLs (site responses are proxied
// either way), plus the real local-filesystem backend, whose folders are
// directories: headObject answers for them and reading one fails with EISDIR.
const backends: Array<{ label: string; make: () => Backend }> = [
  { label: "presignedUrls: false", make: () => ({ presigned: false }) },
  { label: "presignedUrls: true", make: () => ({ presigned: true }) },
  { label: "local filesystem", make: () => ({ localRoot: mkdtempSync(join(tmpdir(), "afs-site-test-")) }) },
];

for (const { label, make } of backends) {
  describe(`site shares (${label})`, () => {
    let h: Harness;
    let site: Created;
    const backend = make();

    beforeAll(async () => {
      h = await setup(backend);
      await seed(h);
      site = await share(h, "/site");
    });

    afterAll(() => {
      if ("localRoot" in backend) rmSync(backend.localRoot, { recursive: true, force: true });
    });

    describe("share-create", () => {
      test("a folder share returns kind site and a /site/<token>/ URL", async () => {
        expect(site.kind).toBe("site");
        expect(site.sharePath).toBe(`/site/${site.token}/`);
        // Absolute when the server knows its public address; relative here.
        expect(site.url.endsWith(site.sharePath)).toBe(true);
        expect(site.maxViews).toBeNull();
        const file = await share(h, "/site/data.json");
        expect(file.kind).toBe("file");
        expect(file.sharePath).toBe(`/share/${file.token}`);
      });

      test("a missing folder is 404", async () => {
        const res = await op(h, { op: "share-create", path: "/nope/" });
        expect(res.status).toBe(404);
        expect((await res.json()).message).toContain("File or folder not found");
      });

      test("maxViews on a folder is rejected", async () => {
        const res = await op(h, { op: "share-create", path: "/site", maxViews: 1 });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("VALIDATION_ERROR");
      });

      test("a site link that never expires serves long after the 7-day maximum, until revoked", async () => {
        const forever = await share(h, "/site", { expiresIn: null });
        expect(forever.expiresAt).toBeNull();
        setSystemTime(new Date(Date.now() + 8 * 86_400_000));
        try {
          expect((await get(h, `/site/${forever.token}/`)).status).toBe(200);
          expect((await get(h, `/site/${site.token}/`)).status).toBe(410);
          expect((await op(h, { op: "share-revoke", id: forever.id })).status).toBe(200);
          expect((await get(h, `/site/${forever.token}/`)).status).toBe(410);
        } finally {
          setSystemTime();
        }
      });
    });

    describe("path resolution", () => {
      test("/site/<t>/ serves index.html as text/html", async () => {
        const res = await get(h, `/site/${site.token}/`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(await res.text()).toContain('fetch("data.json")');
        expectSiteHeaders(res);
      });

      test("HEAD answers like GET without a body", async () => {
        const res = await get(h, `/site/${site.token}/`, { method: "HEAD" });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expect(await res.text()).toBe("");
        expectSiteHeaders(res);
      });

      test("/site/<t> redirects to /site/<t>/", async () => {
        const res = await get(h, `/site/${site.token}`);
        expect(res.status).toBe(301);
        expect(res.headers.get("location")).toBe(`/site/${site.token}/`);
        expectSiteHeaders(res);
      });

      test("/site/<t>/sub with sub/index.html redirects to sub/, which serves it", async () => {
        const res = await get(h, `/site/${site.token}/sub?x=1`);
        expect(res.status).toBe(301);
        expect(res.headers.get("location")).toBe(`/site/${site.token}/sub/?x=1`);
        expectSiteHeaders(res);
        const index = await get(h, `/site/${site.token}/sub/`);
        expect(index.status).toBe(200);
        expect(await index.text()).toBe("<p>sub index</p>");
      });

      test("a missing file or folder is 404, with or without the slash", async () => {
        for (const path of ["missing.html", "missing/", "missing"]) {
          const res = await get(h, `/site/${site.token}/${path}`);
          expect(res.status, path).toBe(404);
          expectSiteHeaders(res, path);
        }
      });

      test("a folder without index.html and one HTML page redirects to that page", async () => {
        const res = await get(h, `/site/${site.token}/lone/?x=1`);
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe("radar.html?x=1");
        expectSiteHeaders(res);
        const page = await get(h, `/site/${site.token}/lone/radar.html`);
        expect(await page.text()).toBe("<p>radar</p>");
      });

      test("a folder without index.html and several pages lists only the pages, escaped", async () => {
        const res = await get(h, `/site/${site.token}/multi/`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
        expectSiteHeaders(res);
        const body = await res.text();
        expect(body).toContain('<a href="a.html">a.html</a>');
        expect(body).toContain('<a href="%3Cb%3E%26.html">&lt;b&gt;&amp;.html</a>');
        expect(body).not.toContain("<b>&");
        // Sub-folders and other files are never enumerated.
        expect(body).not.toContain("deeper");
      });

      test("a folder without any HTML page is 404, with or without the slash", async () => {
        for (const path of ["noindex", "noindex/"]) {
          const res = await get(h, `/site/${site.token}/${path}`);
          expect(res.status, path).toBe(404);
          expectSiteHeaders(res, path);
        }
      });

      test("a folder with a page named without its slash redirects to the slash", async () => {
        const res = await get(h, `/site/${site.token}/multi`);
        expect(res.status).toBe(301);
        expect(res.headers.get("location")).toBe(`/site/${site.token}/multi/`);
      });

      test("serves JSON, JavaScript and encoded names", async () => {
        const json = await get(h, `/site/${site.token}/data.json`);
        expect(json.status).toBe(200);
        expect(json.headers.get("content-type")).toBe("application/json; charset=utf-8");
        expect(await json.json()).toEqual({ ok: true });

        const js = await get(h, `/site/${site.token}/app.js`);
        expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");

        const spaced = await get(h, `/site/${site.token}/a%20b/c%23d.txt`);
        expect(spaced.status).toBe(200);
        expect(await spaced.text()).toBe("spaced");
      });
    });

    describe("comment overlay", () => {
      const flagged = (p: string) => `/site/${site.token}/${p}?__afs_comments=1`;

      test("is added to an HTML page only with the flag; headers are the same either way", async () => {
        const stored = '<!doctype html><img src="pic.png"><script>fetch("data.json")</script>';
        const plainRes = await get(h, `/site/${site.token}/index.html`);
        expect(await plainRes.text()).toBe(stored);
        expect(plainRes.headers.get("content-length")).toBe(String(stored.length));

        const res = await get(h, flagged("index.html"));
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body.startsWith(stored)).toBe(true);
        expect(body).toContain("agent-fs-comments:");
        expect(res.headers.get("content-length")).toBe(String(new TextEncoder().encode(body).length));
        expectSiteHeaders(res);
        expect(res.headers.get("content-type")).toBe(plainRes.headers.get("content-type"));
        expect(res.headers.get("content-security-policy")).toBe(plainRes.headers.get("content-security-policy"));
      });

      test("never touches other files", async () => {
        for (const [p, stored] of [["data.json", '{"ok":true}'], ["app.js", "console.log(1)"], ["noindex/readme.txt", "no index here"]]) {
          const res = await get(h, flagged(p));
          expect(await res.text(), p).toBe(stored);
        }
      });

      test("an unflagged page is the stored bytes exactly", async () => {
        await write(h, "/site/uni.html", "<p>Ünïcødé 日本語</p></body>");
        const res = await get(h, `/site/${site.token}/uni.html?other=1`);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(new TextEncoder().encode("<p>Ünïcødé 日本語</p></body>"));
      });
    });

    describe("link script", () => {
      const stored = '<!doctype html><a href="https://example.com/">out</a>';
      const load = (dest: string | null, query = "") =>
        get(h, `/site/${site.token}/link.html${query}`, dest ? { headers: { "Sec-Fetch-Dest": dest } } : undefined);
      const call = () => `(${JSON.stringify(`/site/${site.token}/`)});</script>`;
      beforeAll(() => write(h, "/site/link.html", stored));

      test("is added to an HTML page loaded in a frame, with the share's path", async () => {
        for (const dest of ["iframe", "frame"]) {
          const res = await load(dest);
          const body = await res.text();
          expect(body).toBe(`${stored}<script>${HTML_LINK_TARGET}${call()}`);
          expect(res.headers.get("content-length")).toBe(String(new TextEncoder().encode(body).length));
          expectSiteHeaders(res);
        }
      });

      test("is not added to a page opened on its own, without the header, or to other files", async () => {
        for (const dest of ["document", null]) expect(await (await load(dest)).text()).toBe(stored);
        const json = await get(h, `/site/${site.token}/data.json`, { headers: { "Sec-Fetch-Dest": "iframe" } });
        expect(await json.text()).toBe('{"ok":true}');
      });

      test("comes after the comment overlay when both apply", async () => {
        const body = await (await load("iframe", "?__afs_comments=1")).text();
        expect(body.indexOf("agent-fs-comments:")).toBeGreaterThan(stored.length);
        expect(body.endsWith(call())).toBe(true);
      });
    });

    describe("escapes", () => {
      test("positive control: the outside file exists and a drive-root site serves it", async () => {
        const root = await share(h, "/");
        const res = await get(h, `/site/${root.token}/other.txt`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("SECRET-OUTSIDE");
      });

      test("dot segments, encoded dots, encoded slashes and NUL never leave the folder", async () => {
        const attempts = [
          "../other.txt",
          "%2e%2e/other.txt",
          "%2E%2E/other.txt",
          "..%2Fother.txt",
          "..%2fother.txt",
          "sub%2F..%2F..%2Fother.txt",
          "..%2F..%2Fother.txt",
          "%2e%2e%2fother.txt",
          "..%5Cother.txt",
          "%252e%252e%252fother.txt",
          "..%2Fsite-other%2Fx.txt",
          "other.txt%00",
          "%00",
          "a%00b/../other.txt",
          "%E0%A4%A",
        ];
        for (const attempt of attempts) {
          const res = await get(h, `/site/${site.token}/${attempt}`);
          const body = await res.text();
          expect([400, 404], attempt).toContain(res.status);
          expect(body, attempt).not.toContain("SECRET");
          expectSiteHeaders(res, attempt);
        }
      });

      test("a double-encoded %2e%2e is decoded once: it names the literal folder, not ..", async () => {
        const res = await get(h, `/site/${site.token}/%252e%252e/other.txt`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("literal dots folder");
      });

      test("an encoded dot-dot that reaches the route is refused with 400", async () => {
        for (const attempt of ["..%2Fother.txt", "sub%2F..%2F..%2Fother.txt", "a%00b"]) {
          const res = await get(h, `/site/${site.token}/${attempt}`);
          expect(res.status, attempt).toBe(400);
        }
      });
    });

    test("views write no share_viewed event and leave views at 0", async () => {
      const fresh = await share(h, "/site");
      for (const path of ["", "data.json", "sub", "sub/", "missing"]) {
        await get(h, `/site/${fresh.token}/${path}`);
      }
      // Through /share/<t> too: the redirect must not spend a view either.
      await get(h, `/share/${fresh.token}`);
      const row = sqlite(h).prepare("SELECT views, last_viewed_at FROM shares WHERE id = ?").get(fresh.id) as any;
      expect(row.views).toBe(0);
      expect(row.last_viewed_at).toBeNull();
      const events = sqlite(h)
        .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'share_viewed' AND resource_id = ?")
        .get(fresh.id) as { n: number };
      expect(events.n).toBe(0);
    });

    test("OPTIONS answers the preflight with 204 and the CORS headers", async () => {
      const res = await get(h, `/site/${site.token}/data.json`, {
        method: "OPTIONS",
        headers: { Origin: "null", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-a" },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-methods")).toBe("GET, HEAD");
      expect(res.headers.get("access-control-allow-headers")).toBe("*");
      expectSiteHeaders(res);
    });

    describe("kind separation", () => {
      test("a file share token on /site/ is 404", async () => {
        const file = await share(h, "/site/data.json");
        for (const path of [`/site/${file.token}/`, `/site/${file.token}/data.json`]) {
          const res = await get(h, path);
          expect(res.status, path).toBe(404);
          expect(await res.text()).not.toContain("ok");
        }
      });

      test("a site token on /share/<t> redirects to /site/<t>/; /raw and /download are 404", async () => {
        const res = await get(h, `/share/${site.token}`);
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe(`/site/${site.token}/`);
        for (const sub of ["raw", "download"]) {
          const bytes = await get(h, `/share/${site.token}/${sub}`);
          expect(bytes.status, sub).toBe(404);
        }
      });

      test("an unknown token is 404", async () => {
        const res = await get(h, `/site/${generateShareToken()}/`);
        expect(res.status).toBe(404);
        expectSiteHeaders(res);
        expect((await get(h, "/site/junk/")).status).toBe(404);
      });
    });

    describe("lifecycle", () => {
      afterEach(() => setSystemTime());

      test("an expired share is 410", async () => {
        const s = await share(h, "/site", { expiresIn: 60 });
        expect((await get(h, `/site/${s.token}/`)).status).toBe(200);
        setSystemTime(new Date(Date.now() + 61_000));
        const res = await get(h, `/site/${s.token}/`);
        expect(res.status).toBe(410);
        expectSiteHeaders(res);
      });

      test("a revoked share is 410", async () => {
        // Its own folder, so the path revoke leaves the other tests' /site shares alone.
        const s = await share(h, "/site/sub");
        expect((await get(h, `/site/${s.token}/`)).status).toBe(200);
        expect((await op(h, { op: "share-revoke", path: "site/sub/" })).status).toBe(200);
        const res = await get(h, `/site/${s.token}/`);
        expect(res.status).toBe(410);
        expect(await res.text()).not.toContain("sub index");
        const ranged = await get(h, `/site/${s.token}/index.html`, { headers: { Range: "bytes=0-2" } });
        expect(ranged.status).toBe(410);
        expect(ranged.headers.get("content-range")).toBeNull();
      });

      test("a share revoked while storage is read releases nothing", async () => {
        const s = await share(h, "/site");
        const s3 = h.s3 as any;
        const original = s3.getObject.bind(s3);
        s3.getObject = async (...args: unknown[]) => {
          const result = await original(...args);
          sqlite(h).prepare("UPDATE shares SET revoked_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000), s.id);
          return result;
        };
        try {
          const res = await get(h, `/site/${s.token}/data.json`);
          expect(res.status).toBe(410);
          expect(await res.text()).not.toContain("ok");
        } finally {
          s3.getObject = original;
        }
      });

      test("a share that expires while storage is read releases nothing", async () => {
        const s = await share(h, "/site", { expiresIn: 60 });
        const s3 = h.s3 as any;
        const original = s3.getObject.bind(s3);
        s3.getObject = async (...args: unknown[]) => {
          const result = await original(...args);
          setSystemTime(new Date(Date.now() + 120_000));
          return result;
        };
        try {
          expect((await get(h, `/site/${s.token}/data.json`)).status).toBe(410);
        } finally {
          s3.getObject = original;
        }
      });
    });

    describe("byte ranges", () => {
      // data.json is `{"ok":true}`: 11 bytes.
      const ranged = (range: string, init: RequestInit = {}, p = "data.json") =>
        get(h, `/site/${site.token}/${p}`, { ...init, headers: { Range: range } });

      test("a whole file advertises Accept-Ranges and exposes the range headers to CORS", async () => {
        const res = await get(h, `/site/${site.token}/data.json`);
        expect(res.status).toBe(200);
        expect(res.headers.get("accept-ranges")).toBe("bytes");
        expect(res.headers.get("access-control-expose-headers")).toBe("Accept-Ranges, Content-Length, Content-Range");
        expect(res.headers.get("content-range")).toBeNull();
      });

      test("closed, open-ended, suffix and overlong ranges are 206 with the right bytes", async () => {
        for (const [range, bytes, body] of [
          ["bytes=1-4", "1-4", '"ok"'],
          ["bytes=6-", "6-10", "true}"],
          ["bytes=-5", "6-10", "true}"],
          ["bytes=-99", "0-10", '{"ok":true}'],
          ["bytes=9-999", "9-10", "e}"],
        ]) {
          const res = await ranged(range);
          expect(res.status, range).toBe(206);
          expect(await res.text(), range).toBe(body);
          expect(res.headers.get("content-range"), range).toBe(`bytes ${bytes}/11`);
          expect(res.headers.get("content-length"), range).toBe(String(body.length));
          expect(res.headers.get("accept-ranges"), range).toBe("bytes");
          expect(res.headers.get("content-type"), range).toBe("application/json; charset=utf-8");
          expectSiteHeaders(res, range);
        }
      });

      test("HEAD with a range answers the 206 headers without a body", async () => {
        const res = await ranged("bytes=1-4", { method: "HEAD" });
        expect(res.status).toBe(206);
        expect(res.headers.get("content-range")).toBe("bytes 1-4/11");
        expect(res.headers.get("content-length")).toBe("4");
        expect(await res.text()).toBe("");
      });

      test("an unsatisfiable range is 416 with the total size", async () => {
        for (const range of ["bytes=11-", "bytes=99-100", "bytes=5-2", "bytes=-0"]) {
          const res = await ranged(range);
          expect(res.status, range).toBe(416);
          expect(res.headers.get("content-range"), range).toBe("bytes */11");
          expectSiteHeaders(res, range);
        }
      });

      test("several ranges, another unit or garbage are ignored: the whole file", async () => {
        for (const range of ["bytes=0-1,4-5", "items=0-1", "bytes=a-b", "bytes=-"]) {
          const res = await ranged(range);
          expect(res.status, range).toBe(200);
          expect(await res.text(), range).toBe('{"ok":true}');
        }
      });

      test("a stored HTML page is ranged, but a page the server changes is served whole", async () => {
        const plainPage = await ranged("bytes=0-8", {}, "index.html");
        expect(plainPage.status).toBe(206);
        expect(await plainPage.text()).toBe("<!doctype");

        for (const init of [{ query: "?__afs_comments=1" }, { dest: "iframe" }]) {
          const res = await get(h, `/site/${site.token}/index.html${init.query ?? ""}`, {
            headers: { Range: "bytes=0-8", ...(init.dest && { "Sec-Fetch-Dest": init.dest }) },
          });
          expect(res.status).toBe(200);
          expect(res.headers.get("content-range")).toBeNull();
          expect(res.headers.get("accept-ranges")).toBeNull();
          const body = await res.text();
          expect(body.startsWith('<!doctype html><img src="pic.png">')).toBe(true);
          expect(res.headers.get("content-length")).toBe(String(new TextEncoder().encode(body).length));
        }
      });

      test("a file over 25 MB serves ranges, each read cut to 25 MB, never the whole object", async () => {
        const size = SITE_MAX_OBJECT_BYTES + 10;
        const bytes = new Uint8Array(size);
        bytes.set([1, 2, 3, 4], size - 4);
        await h.s3.putObject(`${h.orgId}/drives/${h.driveId}/site/movie.mp4`, bytes);

        const s3 = h.s3 as any;
        const original = s3.getObject.bind(s3);
        const ranges: unknown[] = [];
        s3.getObject = async (k: string, v: unknown, opts?: { range?: unknown }) => {
          ranges.push(opts?.range);
          return original(k, v, opts);
        };
        try {
          const tail = await ranged("bytes=-4", {}, "movie.mp4");
          expect(tail.status).toBe(206);
          expect([...new Uint8Array(await tail.arrayBuffer())]).toEqual([1, 2, 3, 4]);
          expect(tail.headers.get("content-range")).toBe(`bytes ${size - 4}-${size - 1}/${size}`);
          expect(tail.headers.get("content-type")).toBe("video/mp4");

          const head = await ranged("bytes=0-", {}, "movie.mp4");
          expect(head.status).toBe(206);
          expect(head.headers.get("content-range")).toBe(`bytes 0-${SITE_MAX_OBJECT_BYTES - 1}/${size}`);
          expect(head.headers.get("content-length")).toBe(String(SITE_MAX_OBJECT_BYTES));
          expect((await head.arrayBuffer()).byteLength).toBe(SITE_MAX_OBJECT_BYTES);

          expect(ranges).toEqual([
            { start: size - 4, end: size - 1 },
            { start: 0, end: SITE_MAX_OBJECT_BYTES - 1 },
          ]);
          // Without a range it is still refused, and says ranges work.
          const whole = await get(h, `/site/${site.token}/movie.mp4`, { method: "HEAD" });
          expect(whole.status).toBe(413);
          expect(whole.headers.get("accept-ranges")).toBe("bytes");
          expect(ranges).toHaveLength(2);
        } finally {
          s3.getObject = original;
        }
      });

      /**
       * Replace `shrink.bin` (10 bytes) with `next` (or run `next`) right before
       * the first ranged read, after the route took the size with a HEAD.
       */
      async function shrinkDuringRead(
        next: Uint8Array | ((original: (...a: any[]) => Promise<any>, args: any[]) => Promise<any>),
        run: () => Response | Promise<Response>,
      ): Promise<{ res: Response; reads: unknown[] }> {
        const k = `${h.orgId}/drives/${h.driveId}/site/shrink.bin`;
        await h.s3.putObject(k, new TextEncoder().encode("0123456789"));
        const s3 = h.s3 as any;
        const original = s3.getObject.bind(s3);
        const reads: unknown[] = [];
        s3.getObject = async (...args: any[]) => {
          reads.push(args[2]?.range ?? "whole");
          if (typeof next === "function") return next(original, args);
          if (reads.length === 1) await h.s3.putObject(k, next);
          return original(...args);
        };
        try {
          return { res: await run(), reads };
        } finally {
          s3.getObject = original;
        }
      }

      test("a file that shrinks under a range read is re-read against its new size", async () => {
        // 10 -> 3 bytes: `bytes=8-` now selects nothing, so 416 with the new size.
        const gone = await shrinkDuringRead(new TextEncoder().encode("abc"), () => ranged("bytes=8-", {}, "shrink.bin"));
        expect(gone.res.status).toBe(416);
        expect(gone.res.headers.get("content-range")).toBe("bytes */3");
        expectSiteHeaders(gone.res);

        // 10 -> 9 bytes: `bytes=8-` is now the one last byte.
        const short = await shrinkDuringRead(new TextEncoder().encode("abcdefghi"), () => ranged("bytes=8-", {}, "shrink.bin"));
        expect(short.res.status).toBe(206);
        expect(await short.res.text()).toBe("i");
        expect(short.res.headers.get("content-range")).toBe("bytes 8-8/9");
        expect(short.res.headers.get("content-length")).toBe("1");
        // The read names its own size (9), and byte 8 is all `bytes=8-` selects
        // in it: served from that read, no second one.
        expect(short.reads).toEqual([{ start: 8, end: 9 }]);
      });

      test("a file replaced by a bigger or smaller one under a range read is served from the new one, on /site and /raw", async () => {
        // Each case: the file is `0123456789` when the route takes its size,
        // then the write op replaces it right before the first ranged read.
        const cases = [
          { next: "abcdefghijkl", range: "bytes=-2", body: "kl", contentRange: "bytes 10-11/12" },
          { next: "abc", range: "bytes=0-1", body: "ab", contentRange: "bytes 0-1/3" },
          { next: "abcdefghijkl", range: "bytes=0-", body: "abcdefghijkl", contentRange: "bytes 0-11/12" },
          { next: "abcdefghi", range: "bytes=2-5", body: "cdef", contentRange: "bytes 2-5/9" },
        ];
        const urls = {
          site: `/site/${site.token}/race.txt`,
          raw: `/orgs/${h.orgId}/drives/${h.driveId}/files/site/race.txt/raw`,
        };
        const s3 = h.s3 as any;
        const original = s3.getObject;
        const got: unknown[] = [];
        const want: unknown[] = [];
        for (const [route, url] of Object.entries(urls)) {
          for (const c of cases) {
            const what = `${route} ${c.next} ${c.range}`;
            await write(h, "/site/race.txt", "0123456789");
            let replaced = false;
            s3.getObject = async (...args: any[]) => {
              if (args[2]?.range && !replaced) {
                replaced = true;
                s3.getObject = original;
                await write(h, "/site/race.txt", c.next);
              }
              return original.apply(s3, args);
            };
            try {
              const auth: Record<string, string> = route === "raw" ? { Authorization: `Bearer ${h.apiKey}` } : {};
              const res = await get(h, url, { headers: { Range: c.range, ...auth } });
              got.push({ what, replaced, status: res.status, body: await res.text(), contentRange: res.headers.get("content-range"), length: res.headers.get("content-length") });
              want.push({ what, replaced: true, status: 206, body: c.body, contentRange: c.contentRange, length: String(c.body.length) });
            } finally {
              s3.getObject = original;
            }
          }
        }
        expect(got).toEqual(want);
      });

      test("a ranged read that reports no total size is never a 206, on /site and /raw", async () => {
        // S3 answered `Content-Range: bytes 0-1/*`: the bytes are `01` of
        // `0123456789`, then the file is replaced before any later HEAD.
        const urls = {
          site: `/site/${site.token}/race.txt`,
          raw: `/orgs/${h.orgId}/drives/${h.driveId}/files/site/race.txt/raw`,
        };
        const s3 = h.s3 as any;
        const original = s3.getObject;
        const got: unknown[] = [];
        for (const [route, url] of Object.entries(urls)) {
          await write(h, "/site/race.txt", "0123456789");
          let replaced = false;
          s3.getObject = async (...args: any[]) => {
            const result = await original.apply(s3, args);
            if (!args[2]?.range || replaced) return result;
            replaced = true;
            await write(h, "/site/race.txt", "abcdefghijkl");
            const { totalSize: _, ...rest } = result;
            return rest;
          };
          try {
            const auth: Record<string, string> = route === "raw" ? { Authorization: `Bearer ${h.apiKey}` } : {};
            const res = await get(h, url, { headers: { Range: "bytes=0-1", ...auth } });
            got.push({ route, replaced, status: res.status, body: await res.text(), contentRange: res.headers.get("content-range") });
          } finally {
            s3.getObject = original;
          }
        }
        expect(got).toEqual(
          ["site", "raw"].map((route) => ({ route, replaced: true, status: 200, body: "abcdefghijkl", contentRange: null })),
        );
      });

      test("storage refusing a range that is past the new end (S3 416) is re-read too", async () => {
        let first = true;
        const { res, reads } = await shrinkDuringRead(async (original, args) => {
          if (!first) return original(...args);
          first = false;
          await h.s3.putObject(args[0], new TextEncoder().encode("abc"));
          throw Object.assign(new Error("The requested range is not satisfiable"), {
            name: "InvalidRange",
            $metadata: { httpStatusCode: 416 },
          });
        }, () => ranged("bytes=8-", {}, "shrink.bin"));
        expect(res.status).toBe(416);
        expect(res.headers.get("content-range")).toBe("bytes */3");
        expect(reads).toEqual([{ start: 8, end: 9 }]);
      });

      test("a file that keeps changing gets a bounded number of range reads, then the whole file", async () => {
        const { res, reads } = await shrinkDuringRead(async (original, args) => {
          const got = await original(...args);
          return args[2]?.range ? { ...got, body: got.body.subarray(1) } : got;
        }, () => ranged("bytes=2-5", {}, "shrink.bin"));
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("0123456789");
        expect(res.headers.get("content-range")).toBeNull();
        expect(reads).toEqual([{ start: 2, end: 5 }, { start: 2, end: 5 }, { start: 2, end: 5 }, "whole"]);
      });

      test("a share revoked during a re-read range releases nothing, not even the size", async () => {
        const s = await share(h, "/site");
        for (const range of ["bytes=8-", "bytes=0-1"]) {
          let first = true;
          const { res } = await shrinkDuringRead(async (original, args) => {
            if (first) {
              first = false;
              sqlite(h).prepare("UPDATE shares SET revoked_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000), s.id);
              await h.s3.putObject(args[0], new TextEncoder().encode("abc"));
              return { ...(await original(...args)), body: new Uint8Array() };
            }
            return original(...args);
          }, () => get(h, `/site/${s.token}/shrink.bin`, { headers: { Range: range } }));
          expect(res.status, range).toBe(410);
          expect(res.headers.get("content-range"), range).toBeNull();
          sqlite(h).prepare("UPDATE shares SET revoked_at = NULL WHERE id = ?").run(s.id);
        }
      });

      test("If-Range is never trusted: the whole file, and still 413 over 25 MB", async () => {
        for (const ifRange of [`"1"`, "Wed, 21 Oct 2015 07:28:00 GMT"]) {
          const res = await get(h, `/site/${site.token}/data.json`, { headers: { Range: "bytes=1-4", "If-Range": ifRange } });
          expect(res.status, ifRange).toBe(200);
          expect(await res.text(), ifRange).toBe('{"ok":true}');
          expect(res.headers.get("content-range"), ifRange).toBeNull();
        }
        await h.s3.putObject(`${h.orgId}/drives/${h.driveId}/site/huge.bin`, new Uint8Array(SITE_MAX_OBJECT_BYTES + 1));
        const huge = await get(h, `/site/${site.token}/huge.bin`, { method: "HEAD", headers: { Range: "bytes=0-0", "If-Range": `"1"` } });
        expect(huge.status).toBe(413);
      });
    });

    test("an object over 25 MB is refused with 413", async () => {
      const key = `${h.orgId}/drives/${h.driveId}/site/big.bin`;
      await h.s3.putObject(key, new Uint8Array(SITE_MAX_OBJECT_BYTES + 1));
      // Refused from its size: the body is never buffered.
      const s3 = h.s3 as any;
      const original = s3.getObject.bind(s3);
      const reads: string[] = [];
      s3.getObject = async (k: string, ...rest: unknown[]) => {
        reads.push(k);
        return original(k, ...rest);
      };
      let res: Response;
      try {
        res = await get(h, `/site/${site.token}/big.bin`);
      } finally {
        s3.getObject = original;
      }
      expect(reads).not.toContain(key);
      expect(res.status).toBe(413);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expectSiteHeaders(res);

      await h.s3.putObject(`${h.orgId}/drives/${h.driveId}/site/edge.bin`, new Uint8Array(SITE_MAX_OBJECT_BYTES));
      const edge = await get(h, `/site/${site.token}/edge.bin`);
      expect(edge.status).toBe(200);
      expect(edge.headers.get("content-length")).toBe(String(SITE_MAX_OBJECT_BYTES));
    });

    test("a small file is one storage read, and its row never overrules the 25 MB cap", async () => {
      const s3 = h.s3 as any;
      const head = s3.headObject;
      let heads = 0;
      s3.headObject = (...args: unknown[]) => (heads++, head.apply(s3, args));
      try {
        const res = await get(h, `/site/${site.token}/data.json`);
        expect(await res.text()).toBe('{"ok":true}');
        expect(heads).toBe(0);
        // A range needs the size of the object it is cut from.
        const range = await get(h, `/site/${site.token}/data.json`, { headers: { Range: "bytes=1-4" } });
        expect(range.status).toBe(206);
        expect(heads).toBe(1);
      } finally {
        s3.headObject = head;
      }
      await write(h, "/site/grown.txt", "small");
      await h.s3.putObject(`${h.orgId}/drives/${h.driveId}/site/grown.txt`, new Uint8Array(SITE_MAX_OBJECT_BYTES + 1000));
      const read = s3.getObject;
      let largest = 0;
      s3.getObject = async (...args: unknown[]) => {
        const result = await read.apply(s3, args);
        largest = Math.max(largest, result.body.length);
        return result;
      };
      try {
        expect((await get(h, `/site/${site.token}/grown.txt`)).status).toBe(413);
        expect(largest).toBe(SITE_MAX_OBJECT_BYTES + 1);
      } finally {
        s3.getObject = read;
      }
    });

    test("a drive-root site serves the root index.html", async () => {
      await write(h, "/index.html", "<p>root</p>");
      const root = await share(h, "/");
      expect(root.kind).toBe("site");
      const res = await get(h, `/site/${root.token}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<p>root</p>");
      const nested = await get(h, `/site/${root.token}/site/sub`);
      expect(nested.status).toBe(301);
      expect(nested.headers.get("location")).toBe(`/site/${root.token}/site/sub/`);
    });
  });
}

describe("site route plumbing", () => {
  test("/health advertises html-sites and html-comments", async () => {
    const h = await setup();
    const res = await h.app.request("/health");
    const { features } = await res.json();
    expect(features).toContain("html-sites");
    expect(features).toContain("html-comments");
  });

  test("has its own per-IP limit, and the 429 carries the site headers", async () => {
    const saved = process.env.AGENT_FS_SITE_RATE_LIMIT;
    process.env.AGENT_FS_SITE_RATE_LIMIT = "2";
    try {
      const h = await setup();
      await seed(h);
      const s = await share(h, "/site");
      const statuses: number[] = [];
      let refused: Response | null = null;
      for (let i = 0; i < 3; i++) {
        const res = await get(h, `/site/${s.token}/data.json`);
        statuses.push(res.status);
        if (res.status === 429) refused ??= res;
      }
      expect(statuses).toEqual([200, 200, 429]);
      expectSiteHeaders(refused!);
      // The /share limit is separate (disabled here).
      expect((await get(h, `/share/${s.token}`)).status).toBe(302);
    } finally {
      if (saved === undefined) delete process.env.AGENT_FS_SITE_RATE_LIMIT;
      else process.env.AGENT_FS_SITE_RATE_LIMIT = saved;
    }
  });

  test("an internal error is a generic 500 with the site headers", async () => {
    const h = await setup();
    await seed(h);
    const s = await share(h, "/site");
    (h.s3 as any).getObject = async () => {
      throw new Error("bucket secret-bucket at https://internal.example unreachable");
    };
    const res = await get(h, `/site/${s.token}/data.json`);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Something went wrong");
    expectSiteHeaders(res);
  });
});
