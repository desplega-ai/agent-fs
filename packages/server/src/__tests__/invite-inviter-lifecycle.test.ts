import { describe, test, expect, beforeAll } from "bun:test";
import { createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";
import type { DB } from "@/core";

let db: DB;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  db = createTestDb();
  app = createApp(db, new MockS3Client() as any);
});

function send(key: string, method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function register(email: string) {
  const res = await app.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(res.status).toBe(200);
  return res.json() as Promise<{ apiKey: string; userId: string }>;
}

async function invite(key: string, orgId: string, email: string) {
  const res = await send(key, "POST", `/orgs/${orgId}/members/invite`, { email, role: "admin" });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { status: string; token: string; inviteId: string };
  expect(body.status).toBe("pending");
  return body;
}

/**
 * An org with two admins: the owner, and `second`, who joined through the
 * normal invite flow. `second` has one open admin invite out for `guest`,
 * an account that is not in the org.
 */
async function setup(tag: string) {
  const owner = await register(`${tag}-owner@example.test`);
  const second = await register(`${tag}-second@example.test`);
  const guest = await register(`${tag}-guest@example.test`);

  const created = await send(owner.apiKey, "POST", "/orgs", { name: `${tag}-org` });
  expect(created.status).toBe(201);
  const orgId = (await created.json()).id as string;

  const joining = await invite(owner.apiKey, orgId, `${tag}-second@example.test`);
  expect((await send(second.apiKey, "POST", `/invites/${joining.token}/accept`, {})).status).toBe(200);

  const open = await invite(second.apiKey, orgId, `${tag}-guest@example.test`);
  return { owner, second, guest, orgId, open };
}

/** Accept as the guest, then read what the guest holds in the org. */
async function acceptAndObserve(s: Awaited<ReturnType<typeof setup>>) {
  const accept = await send(s.guest.apiKey, "POST", `/invites/${s.open.token}/accept`, {});
  const list = await send(s.owner.apiKey, "GET", `/orgs/${s.orgId}/members`);
  expect(list.status).toBe(200);
  const members = (await list.json()).members as Array<{ userId: string; role: string }>;
  const files = await send(s.guest.apiKey, "POST", `/orgs/${s.orgId}/ops`, { op: "ls", path: "/" });
  return {
    accepted: accept.status === 200,
    orgRole: members.find((m) => m.userId === s.guest.userId)?.role ?? null,
    canListFiles: files.status === 200,
  };
}

const JOINED_AS_ADMIN = { accepted: true, orgRole: "admin", canListFiles: true };
const NOT_JOINED = { accepted: false, orgRole: null, canListFiles: false };

describe("controls", () => {
  test("an invite from a current admin is accepted", async () => {
    expect(await acceptAndObserve(await setup("ctl-live"))).toEqual(JOINED_AS_ADMIN);
  });

  test("an invite that another admin revoked is refused", async () => {
    const s = await setup("ctl-revoked");
    expect((await send(s.owner.apiKey, "DELETE", `/orgs/${s.orgId}/invites/${s.open.inviteId}`)).status).toBe(200);
    expect(await acceptAndObserve(s)).toEqual(NOT_JOINED);
  });

  test("a member key minted by an admin stops working when that admin is removed", async () => {
    const s = await setup("ctl-key");
    const minted = await send(s.second.apiKey, "POST", `/orgs/${s.orgId}/members/${s.owner.userId}/keys`, { label: "ctl" });
    expect(minted.status).toBe(201);
    const key = (await minted.json()).apiKey as string;
    expect((await send(key, "GET", `/orgs/${s.orgId}`)).status).toBe(200);
    expect((await send(s.owner.apiKey, "DELETE", `/orgs/${s.orgId}/members/${s.second.userId}`)).status).toBe(200);
    expect((await send(key, "GET", `/orgs/${s.orgId}`)).status).toBe(401);
  });
});

describe("an open invite ends with the admin role it was created on", () => {
  test("removing the inviting admin from the org ends the invite", async () => {
    const s = await setup("removed");
    expect((await send(s.owner.apiKey, "DELETE", `/orgs/${s.orgId}/members/${s.second.userId}`)).status).toBe(200);
    // The removal took effect: the former admin has no access left of their own.
    expect((await send(s.second.apiKey, "GET", `/orgs/${s.orgId}`)).status).not.toBe(200);
    expect(await acceptAndObserve(s)).toEqual(NOT_JOINED);
  });

  test("demoting the inviting admin ends the invite", async () => {
    const s = await setup("demoted");
    expect((await send(s.owner.apiKey, "PATCH", `/orgs/${s.orgId}/members/${s.second.userId}`, { role: "viewer" })).status).toBe(200);
    // The demotion took effect: they can no longer invite anyone.
    expect(
      (await send(s.second.apiKey, "POST", `/orgs/${s.orgId}/members/invite`, { email: "demoted-other@example.test", role: "viewer" })).status
    ).toBe(403);
    expect(await acceptAndObserve(s)).toEqual(NOT_JOINED);
  });
});
