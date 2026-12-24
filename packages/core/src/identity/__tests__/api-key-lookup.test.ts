import { expect, test } from "bun:test";
import { createDatabase } from "../../db/index.js";
import { createUserApiKey } from "../api-keys.js";
import { createUser, getUserByApiKey, resetApiKey } from "../users.js";
import { listUserOrgs } from "../orgs.js";

function setup() {
  const db = createDatabase(":memory:");
  const { user, apiKey } = createUser(db, { email: "u@example.test" });
  const orgId = listUserOrgs(db, user.id)[0].id;
  return { db, user, apiKey, orgId };
}

// The compiled statement outlives the first call, so each change below comes after a call that succeeded.
test("a key stops working on the next call after it is revoked, reset or its user is gone", () => {
  const { db, user, apiKey, orgId } = setup();
  const mint = () => createUserApiKey(db, { userId: user.id, label: "k", actorId: user.id });
  const [revoked, orphan] = [mint(), mint()];
  expect(getUserByApiKey(db, revoked.apiKey)).toEqual({ ...user, scopeOrgId: null, keyId: revoked.id });
  expect(getUserByApiKey(db, apiKey)).toEqual({ ...user, scopeOrgId: null, keyId: "primary" });

  db.$client.run("UPDATE user_api_keys SET revoked_at = 1 WHERE id = ?", [revoked.id]);
  expect(getUserByApiKey(db, revoked.apiKey)).toBeNull();
  const reset = resetApiKey(db, { userId: user.id, actorId: user.id, orgId });
  expect(getUserByApiKey(db, apiKey)).toBeNull();
  expect(getUserByApiKey(db, reset.apiKey)?.keyId).toBe("primary");

  expect(getUserByApiKey(db, orphan.apiKey)?.keyId).toBe(orphan.id);
  db.$client.run("UPDATE user_api_keys SET user_id = 'nobody' WHERE id = ?", [orphan.id]);
  expect(getUserByApiKey(db, orphan.apiKey)).toBeNull();
  db.$client.close();
});

test("only a full key matches: not its hash, a prefix, another case, an empty string or a wildcard", () => {
  const { db, user, apiKey } = setup();
  const { apiKey: extra } = createUserApiKey(db, { userId: user.id, label: "k", actorId: user.id });
  const hash = (db.$client.query("SELECT api_key_hash AS h FROM users").get() as { h: string }).h;
  for (const key of ["", " ", "%", "af_", hash, "revoked:", apiKey.slice(0, -1), `${apiKey} `, extra.toUpperCase(), `${extra}\0`]) {
    expect(getUserByApiKey(db, key)).toBeNull();
  }
  db.$client.close();
});

test("the lookup reads both key indexes and no table from start to end", () => {
  const { db, apiKey } = setup();
  const texts: string[] = [];
  const query = db.$client.query.bind(db.$client);
  db.$client.query = ((sql: string) => (texts.push(sql), query(sql))) as typeof db.$client.query;
  getUserByApiKey(db, apiKey);
  expect(texts).toHaveLength(1);
  const plan = (query(`EXPLAIN QUERY PLAN ${texts[0]}`).all("h") as { detail: string }[]).map((step) => step.detail).join("\n");
  expect(plan).toContain("idx_users_api_key_hash");
  expect(plan).toContain("user_api_keys_key_hash_uq");
  expect(plan).not.toContain("SCAN");
  db.$client.close();
});
