import { describe, test, expect, afterAll, afterEach, setSystemTime } from "bun:test";
import { createTestDb, MockS3Client, rawDb } from "../../../core/src/test-utils.js";
import { SHARE_UNLOCK_TTL_SECONDS } from "../../../core/src/ops/share.js";
import { createApp } from "../app.js";
import { buildCsp, PASSWORD_PAGE_CSP, renderPasswordPage } from "../share/render.js";
import { UnlockLimiter } from "../share/unlock-limit.js";

// Same as share.test.ts: these tests make many requests from one "IP".
process.env.AGENT_FS_SHARE_RATE_LIMIT = "0";
const savedGeneralRateLimit = process.env.AGENT_FS_RATE_LIMIT;
process.env.AGENT_FS_RATE_LIMIT = "0";
afterAll(() => {
  if (savedGeneralRateLimit === undefined) delete process.env.AGENT_FS_RATE_LIMIT;
  else process.env.AGENT_FS_RATE_LIMIT = savedGeneralRateLimit;
});
afterEach(() => {
  setSystemTime();
  delete process.env.FLY_APP_NAME;
});

const PW = "correct horse battery";

async function setup() {
  const db = createTestDb();
  const s3 = new MockS3Client({ capabilities: { presignedUrls: false } });
  const app = createApp(db, s3 as any);
  const reg = await app.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `pw-${Math.random().toString(36).slice(2)}@example.com` }),
  });
  const { apiKey, orgId } = await reg.json();
  const op = async (body: Record<string, unknown>) => {
    const res = await app.request(`/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  await op({ op: "write", path: "/docs/secret-report.md", content: "# Quarterly numbers" });
  await op({ op: "write", path: "/docs/other.md", content: "# Other" });
  const share = async (extra: Record<string, unknown> = {}, path = "/docs/secret-report.md") => {
    const r = await op({ op: "share-create", path, ...extra });
    expect(r.status).toBe(200);
    return { ...r.body, token: (r.body.sharePath as string).replace("/share/", "") };
  };
  const sqlite = rawDb(db);
  const views = async (id: string) => (await sqlite.prepare("SELECT views FROM shares WHERE id = ?").get(id) as any).views;
  return { app, db, op, share, sqlite, views };
}

type H = Awaited<ReturnType<typeof setup>>;

function unlock(h: H, token: string, password: string, headers: Record<string, string> = {}) {
  return h.app.request(`/share/${token}/unlock`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ password }).toString(),
  });
}

/** `name=value` of the session cookie, ready for a Cookie header. */
function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")!.split(";")[0];
}

describe("password share links", () => {
  test("an unprotected link opens as before", async () => {
    const h = await setup();
    const s = await h.share();
    expect(s.protected).toBe(false);
    const res = await h.app.request(`/share/${s.token}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Quarterly numbers");
  });

  test("the form reveals nothing about the file, and bots and HEAD get no details either", async () => {
    const h = await setup();
    const s = await h.share({ password: PW });
    expect(s.protected).toBe(true);
    const res = await h.app.request(`/share/${s.token}`);
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self'");
    const page = await res.text();
    expect(page).toContain('type="password"');
    expect(page).not.toContain("secret-report");
    expect(page).not.toContain("Quarterly");

    const bot = await h.app.request(`/share/${s.token}`, { headers: { "User-Agent": "Slackbot-LinkExpanding 1.0" } });
    expect(await bot.text()).not.toContain("secret-report");
    expect((await h.app.request(`/share/${s.token}`, { method: "HEAD" })).status).toBe(200);
    expect(await h.views(s.id)).toBe(0);
  });

  test("a password in the query string is ignored", async () => {
    const h = await setup();
    const s = await h.share({ password: PW });
    for (const q of ["password", "key"]) {
      const res = await h.app.request(`/share/${s.token}?${q}=${encodeURIComponent(PW)}`);
      expect(res.status).toBe(401);
    }
  });

  test("a correct password counts one view and sets a scoped session cookie that survives refreshes", async () => {
    const h = await setup();
    const s = await h.share({ password: PW });
    const res = await unlock(h, s.token, PW, { Host: "fs.example.com", "X-Forwarded-Proto": "https" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/share/${s.token}`);
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain(`Path=/share/${s.token}`);
    expect(setCookie).toContain("Secure");
    // Grants are stored at second precision, so the cookie may be a second short.
    expect(Number(/Max-Age=(\d+)/.exec(setCookie)![1])).toBeGreaterThanOrEqual(SHARE_UNLOCK_TTL_SECONDS - 1);
    expect(await h.views(s.id)).toBe(1);

    const cookie = cookieOf(res);
    for (let i = 0; i < 3; i++) {
      const page = await h.app.request(`/share/${s.token}`, { headers: { Cookie: cookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Quarterly numbers");
    }
    expect(await h.views(s.id)).toBe(1);

    expect((await h.app.request(`/share/${s.token}/download`, { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await h.app.request(`/share/${s.token}/download`)).status).toBe(403);
  });

  test("no Secure flag on plain http", async () => {
    const h = await setup();
    const s = await h.share({ password: PW });
    const res = await unlock(h, s.token, PW, { Host: "fs.example.com" });
    expect(res.headers.get("set-cookie")).not.toContain("Secure");
  });

  test("raw bytes need the session too", async () => {
    const h = await setup();
    await h.op({ op: "write", path: "/docs/pic.png", content: "png" });
    const s = await h.share({ password: PW }, "/docs/pic.png");
    expect((await h.app.request(`/share/${s.token}/raw`)).status).toBe(403);
    const cookie = cookieOf(await unlock(h, s.token, PW));
    expect((await h.app.request(`/share/${s.token}/raw`, { headers: { Cookie: cookie } })).status).toBe(200);
  });

  test("wrong guesses: 401, then 429 with Retry-After from the 6th; another address is not locked", async () => {
    process.env.FLY_APP_NAME = "test";
    const h = await setup();
    const s = await h.share({ password: PW });
    const a = { "Fly-Client-IP": "10.0.0.1" };
    for (let i = 0; i < 5; i++) {
      const res = await unlock(h, s.token, "wrong password", a);
      expect(res.status).toBe(401);
      expect(await res.text()).toContain("Wrong password.");
    }
    const locked = await unlock(h, s.token, PW, a);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await locked.text()).toContain("Too many attempts. Try again in 15 minutes.");

    const other = await unlock(h, s.token, PW, { "Fly-Client-IP": "10.0.0.2" });
    expect(other.status).toBe(303);
  });

  test("30 concurrent wrong guesses: only 5 reach the password check", async () => {
    const h = await setup();
    const s = await h.share({ password: PW });
    const results = await Promise.all(Array.from({ length: 30 }, () => unlock(h, s.token, "wrong password")));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((x) => x === 401)).toHaveLength(5);
    expect(statuses.filter((x) => x === 429)).toHaveLength(25);
  });

  test("with maxViews 1, a second browser gets the expired page while the first keeps its session", async () => {
    const h = await setup();
    const s = await h.share({ password: PW, maxViews: 1 });
    const cookie = cookieOf(await unlock(h, s.token, PW));
    expect((await h.app.request(`/share/${s.token}`)).status).toBe(410);
    expect((await unlock(h, s.token, PW)).status).toBe(410);
    expect((await h.app.request(`/share/${s.token}`, { headers: { Cookie: cookie } })).status).toBe(200);
  });

  test("revoke ends the session", async () => {
    const h = await setup();
    const s = await h.share({ password: PW });
    const cookie = cookieOf(await unlock(h, s.token, PW));
    expect((await h.op({ op: "share-revoke", id: s.id })).status).toBe(200);
    expect((await h.app.request(`/share/${s.token}`, { headers: { Cookie: cookie } })).status).toBe(410);
    expect((await h.app.request(`/share/${s.token}/download`, { headers: { Cookie: cookie } })).status).toBe(410);
  });

  test("the session expires after its TTL", async () => {
    const h = await setup();
    const s = await h.share({ password: PW, expiresIn: 604800 });
    const cookie = cookieOf(await unlock(h, s.token, PW));
    setSystemTime(new Date(Date.now() + (SHARE_UNLOCK_TTL_SECONDS + 5) * 1000));
    expect((await h.app.request(`/share/${s.token}`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  test("the session of one link does not open another", async () => {
    const h = await setup();
    const a = await h.share({ password: PW });
    const b = await h.share({ password: PW }, "/docs/other.md");
    const cookie = cookieOf(await unlock(h, a.token, PW));
    expect((await h.app.request(`/share/${b.token}`, { headers: { Cookie: cookie } })).status).toBe(401);
    expect((await h.app.request(`/share/${b.token}/download`, { headers: { Cookie: cookie } })).status).toBe(403);
  });

  test("a folder cannot get a password", async () => {
    const h = await setup();
    const r = await h.op({ op: "share-create", path: "/docs", generatePassword: true });
    expect(r.status).toBe(400);
  });
});

describe("UnlockLimiter", () => {
  test("50 failures across addresses lock the share once and say so once", () => {
    let now = 1_000_000;
    const limiter = new UnlockLimiter({ now: () => now });
    let tripped = 0;
    for (let i = 0; i < 50; i++) {
      const r = limiter.begin("s1", `ip${i}`);
      expect(r.locked).toBe(false);
      if (!r.locked && r.tripped) tripped++;
    }
    expect(tripped).toBe(1);
    expect(limiter.begin("s1", "fresh")).toMatchObject({ locked: true });
    expect(limiter.begin("s2", "fresh")).toMatchObject({ locked: false });
    now += 60 * 60_000 + 1;
    expect(limiter.begin("s1", "fresh")).toMatchObject({ locked: false });
  });

  test("a success clears the address's failures", () => {
    const limiter = new UnlockLimiter();
    for (let i = 0; i < 4; i++) limiter.begin("s", "ip");
    limiter.begin("s", "ip");
    limiter.succeed("s", "ip");
    for (let i = 0; i < 5; i++) expect(limiter.begin("s", "ip")).toMatchObject({ locked: false });
    expect(limiter.begin("s", "ip")).toMatchObject({ locked: true });
  });

  test("a success takes back only its own attempt from the link's count", () => {
    const limiter = new UnlockLimiter({ perShare: 3 });
    limiter.begin("s", "ip");
    limiter.begin("s", "ip");
    limiter.succeed("s", "ip");
    expect(limiter.begin("s", "b")).toMatchObject({ locked: false, tripped: false });
    expect(limiter.begin("s", "c")).toMatchObject({ locked: false, tripped: true });
    expect(limiter.begin("s", "d")).toMatchObject({ locked: true });
  });

  test("two right passwords at once from one address leave no failure behind", () => {
    const limiter = new UnlockLimiter({ perShare: 2 });
    limiter.begin("s", "ip");
    limiter.begin("s", "ip");
    limiter.succeed("s", "ip");
    limiter.succeed("s", "ip");
    expect(limiter.begin("s", "a")).toMatchObject({ locked: false, tripped: false });
  });

  describe("attempts on other links", () => {
    /** One attempt on each of 10,000 other links, from as many addresses. */
    function useOtherLinks(limiter: UnlockLimiter): void {
      for (let i = 0; i < 10_000; i++) limiter.begin(`other${i}`, `ip${i}`);
    }

    test("do not end a link's lockout", () => {
      const limiter = new UnlockLimiter({ perShare: 3, now: () => 1_000_000 });
      for (const ip of ["a", "b", "c"]) expect(limiter.begin("s", ip)).toMatchObject({ locked: false });
      expect(limiter.begin("s", "d")).toMatchObject({ locked: true });
      useOtherLinks(limiter);
      expect(limiter.begin("s", "d")).toMatchObject({ locked: true });
    });

    test("do not lower a link's count before it locks", () => {
      const limiter = new UnlockLimiter({ perShare: 3, now: () => 1_000_000 });
      limiter.begin("s", "a");
      limiter.begin("s", "b");
      useOtherLinks(limiter);
      expect(limiter.begin("s", "c")).toMatchObject({ locked: false, tripped: true });
      expect(limiter.begin("s", "d")).toMatchObject({ locked: true });
    });

    test("do not end one address's lockout", () => {
      const limiter = new UnlockLimiter({ now: () => 1_000_000 });
      for (let i = 0; i < 5; i++) expect(limiter.begin("s", "a")).toMatchObject({ locked: false });
      useOtherLinks(limiter);
      expect(limiter.begin("s", "a")).toMatchObject({ locked: true });
      expect(limiter.begin("s", "b")).toMatchObject({ locked: false });
    });
  });

  test("a link is forgotten once its window ends, and no earlier", () => {
    let now = 1_000_000;
    const limiter = new UnlockLimiter({ now: () => now });
    const tracked = () => (limiter as any).failures.size;
    for (let i = 0; i < 100; i++) limiter.begin(`s${i}`, "ip");
    now += 60 * 60_000 - 1;
    limiter.begin("s0", "ip");
    expect(tracked()).toBe(100);
    now += 1;
    limiter.begin("new", "ip");
    expect(tracked()).toBe(2); // "s0" and "new"
  });
});

test("only the password page relaxes form-action", () => {
  expect(PASSWORD_PAGE_CSP).toContain("form-action 'self'");
  expect(buildCsp(null)).toContain("form-action 'none'");
  expect(renderPasswordPage({ token: "t" })).toContain('action="/share/t/unlock"');
});
