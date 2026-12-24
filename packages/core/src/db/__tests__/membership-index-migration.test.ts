import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDrivesForUser, listManageableDrives } from "../../identity/drives.js";
import { CREATE_TABLES_SQL } from "@/storage-sqlite/raw.js";
import { createTestDb, rawDb } from "../../test-utils.js";
import { createDatabase } from "../index.js";

const plan = (sqlite: Database, sql: string) =>
  (sqlite.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(({ detail }) => detail).join("\n");
const rows = (sqlite: Database) =>
  ["org_members", "drives", "drive_members"].map((table) => sqlite.query(`SELECT * FROM ${table}`).all());

test("an existing database gets the membership indexes, and org and drive lookups stop scanning every org", () => {
  const directory = mkdtempSync(join(tmpdir(), "afs-membership-index-"));
  const path = join(directory, "existing.db");
  let sqlite = new Database(path);
  try {
    const oldSql = CREATE_TABLES_SQL.replace(/CREATE INDEX IF NOT EXISTS (idx_org_members_user|idx_drives_org) .*;\n/g, "");
    expect(oldSql).not.toMatch(/idx_org_members_user|idx_drives_org/);
    sqlite.exec(oldSql);
    sqlite.exec(`
      INSERT INTO users (id, email, api_key_hash, created_at) VALUES ('u', 'u@example.test', 'h', 1);
      INSERT INTO orgs (id, name, created_at) VALUES ('o', 'o', 1);
      INSERT INTO org_members VALUES ('o', 'u', 'admin');
      INSERT INTO drives VALUES ('d', 'o', 'default', 1, 1);
      INSERT INTO drive_members VALUES ('d', 'u', 'admin');
    `);
    const before = rows(sqlite);
    sqlite.close();

    sqlite = createDatabase(path).$client;
    expect(rows(sqlite)).toEqual(before);

    // The query shapes of resolveContext, listUserOrgs, listDrivesForUser and listManageableDrives.
    const defaultDrive = plan(sqlite, "SELECT * FROM drives WHERE org_id = 'o' AND is_default = 1");
    const userOrgs = plan(sqlite, "SELECT o.name FROM org_members m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = 'u'");
    const userDrives = plan(sqlite, "SELECT d.name FROM drives d JOIN drive_members m ON m.drive_id = d.id WHERE d.org_id = 'o' AND m.user_id = 'u' ORDER BY m.drive_id");
    const manageable = plan(sqlite, "SELECT d.name FROM drives d LEFT JOIN drive_members m ON m.drive_id = d.id AND m.user_id = 'u' WHERE d.org_id = 'o'");
    expect(defaultDrive).toContain("idx_drives_org");
    expect(userOrgs).toContain("idx_org_members_user");
    expect(userDrives).toContain("idx_drives_org");
    expect([defaultDrive, userOrgs, userDrives, manageable].join("\n")).not.toContain("SCAN");
  } finally {
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the drive list keeps its order by drive id, because the CLI falls back to the first drive", async () => {
  const db = createTestDb();
  for (const insert of [
    "users (id, email, api_key_hash, created_at) VALUES ('u', 'u@example.test', 'h', 1), ('v', 'v@example.test', 'i', 1)",
    "orgs (id, name, created_at) VALUES ('o', 'o', 1)",
    "org_members (org_id, user_id, role) VALUES ('o', 'u', 'viewer'), ('o', 'v', 'admin')",
    "drives (id, org_id, name, is_default, created_at) VALUES ('c', 'o', 'default', 1, 1), ('b', 'o', 'older', 0, 2), ('a', 'o', 'newer', 0, 3)",
    "drive_members (drive_id, user_id, role) VALUES ('b', 'u', 'editor'), ('a', 'u', 'admin'), ('b', 'v', 'admin')",
  ]) await rawDb(db).exec(`INSERT INTO ${insert}`);
  expect((await listDrivesForUser(db, "o", "u")).map((drive) => drive.id)).toEqual(["a", "b"]);
  expect(await listManageableDrives(db, "o", "u")).toEqual([{ id: "a", name: "newer", isDefault: false, myRole: "admin" }]);
  expect((await listManageableDrives(db, "o", "v")).map(({ id, myRole }) => [id, myRole])).toEqual([["c", null], ["b", "admin"], ["a", null]]);
});
