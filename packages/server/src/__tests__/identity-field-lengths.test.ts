import { beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@/core";
import type { DB } from "@/core";
import { createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";

let db: DB;
let app: ReturnType<typeof createApp>;
let account: { apiKey: string; orgId: string };

async function post(path: string, body: unknown, apiKey?: string) {
  const res = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** An email of exactly `length` characters. */
const email = (length: number, local = "") => `${local.padEnd(length - "@x.test".length, "e")}@x.test`;

const counts = async () => ({
  users: (await db.select().from(schema.users).all()).length,
  orgs: (await db.select().from(schema.orgs).all()).length,
  drives: (await db.select().from(schema.drives).all()).length,
  invites: (await db.select().from(schema.orgInvites).all()).length,
});

beforeAll(async () => {
  db = createTestDb();
  app = createApp(db, new MockS3Client() as any);
  account = (await post("/auth/register", { email: "admin@x.test" })).body;
});

describe("lengths of emails, org names and drive names", () => {
  test("an email of 254 characters registers and can be invited", async () => {
    expect((await post("/auth/register", { email: email(254) })).status).toBe(200);

    const invite = { email: email(254, "invited"), role: "viewer" };
    expect((await post(`/orgs/${account.orgId}/members/invite`, invite, account.apiKey)).body.status).toBe("pending");
  });

  test("a longer email gets 400 and stores nothing", async () => {
    const before = await counts();
    const refused = { error: "VALIDATION_ERROR", field: "email", message: "email must be at most 254 characters" };

    const registered = await post("/auth/register", { email: email(255) });
    expect(registered).toEqual({ status: 400, body: refused });

    const invite = { email: email(255), role: "viewer" };
    const invited = await post(`/orgs/${account.orgId}/members/invite`, invite, account.apiKey);
    expect(invited).toEqual({ status: 400, body: refused });

    expect(await counts()).toEqual(before);
  });

  test("an org or drive name of 255 characters is accepted", async () => {
    const name = "n".repeat(255);
    for (const path of ["/orgs", `/orgs/${account.orgId}/drives`]) {
      const created = await post(path, { name }, account.apiKey);
      expect(created.status).toBe(201);
      expect(created.body.name).toBe(name);
    }
  });

  test("a longer name, or one that is not a string, gets 400 and stores nothing", async () => {
    const before = await counts();
    for (const path of ["/orgs", `/orgs/${account.orgId}/drives`]) {
      for (const name of ["n".repeat(256), ["n".repeat(256)], undefined]) {
        expect(await post(path, { name }, account.apiKey)).toEqual({
          status: 400,
          body: { error: "VALIDATION_ERROR", field: "name", message: "name must be a string of at most 255 characters" },
        });
      }
    }
    expect(await counts()).toEqual(before);
  });
});
