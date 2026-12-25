import { expect, test } from "bun:test";
import { createTestDb, onPostgres, rawDb, recordQueries } from "../../test-utils.js";
import { createUserApiKey } from "../api-keys.js";
import { createUser, getUserByApiKey, resetApiKey } from "../users.js";
import { listUserOrgs } from "../orgs.js";

async function setup() {
  const db = createTestDb();
  const { user, apiKey } = await createUser(db, { email: "u@example.test" });
  const orgId = (await listUserOrgs(db, user.id))[0].id;
  return { db, user, apiKey, orgId };
}

// The compiled statement outlives the first call, so each change below comes after a call that succeeded.
test("a key stops working on the next call after it is revoked, reset or its user is gone", async () => {
  const { db, user, apiKey, orgId } = await setup();
  const mint = () => createUserApiKey(db, { userId: user.id, label: "k", actorId: user.id });
  const [revoked, orphan] = [await mint(), await mint()];
  expect(await getUserByApiKey(db, revoked.apiKey)).toEqual({ ...user, scopeOrgId: null, keyId: revoked.id });
  expect(await getUserByApiKey(db, apiKey)).toEqual({ ...user, scopeOrgId: null, keyId: "primary" });

  await rawDb(db).query("UPDATE user_api_keys SET revoked_at = 1 WHERE id = ?").run(revoked.id);
  expect(await getUserByApiKey(db, revoked.apiKey)).toBeNull();
  const reset = await resetApiKey(db, { userId: user.id, actorId: user.id, orgId });
  expect(await getUserByApiKey(db, apiKey)).toBeNull();
  expect((await getUserByApiKey(db, reset.apiKey))?.keyId).toBe("primary");

  expect((await getUserByApiKey(db, orphan.apiKey))?.keyId).toBe(orphan.id);
  await rawDb(db).query("UPDATE user_api_keys SET user_id = 'nobody' WHERE id = ?").run(orphan.id);
  expect(await getUserByApiKey(db, orphan.apiKey)).toBeNull();
});

test("only a full key matches: not its hash, a prefix, another case, an empty string or a wildcard", async () => {
  const { db, user, apiKey } = await setup();
  const { apiKey: extra } = await createUserApiKey(db, { userId: user.id, label: "k", actorId: user.id });
  const { h: hash } = (await rawDb(db).query("SELECT api_key_hash AS h FROM users").get()) as { h: string };
  for (const key of ["", " ", "%", "af_", hash, "revoked:", apiKey.slice(0, -1), `${apiKey} `, extra.toUpperCase(), `${extra}\0`]) {
    expect(await getUserByApiKey(db, key)).toBeNull();
  }
});

test.skipIf(onPostgres)("the lookup reads both key indexes and no table from start to end", async () => {
  const { db, apiKey } = await setup();
  const queries = recordQueries(db);
  await getUserByApiKey(db, apiKey);
  expect(queries).toHaveLength(1);
  const plan = (db.$client.query(`EXPLAIN QUERY PLAN ${queries[0].sql}`).all("h") as { detail: string }[]).map((step) => step.detail).join("\n");
  expect(plan).toContain("idx_users_api_key_hash");
  expect(plan).toContain("user_api_keys_key_hash_uq");
  expect(plan).not.toContain("SCAN");
});
