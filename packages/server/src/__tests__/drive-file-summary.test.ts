import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createTestDb, MockS3Client } from "../../../core/src/test-utils.js";
import { createDrive, createUser, listDrives, listDrivesForUser, listUserOrgs, setDriveMember } from "@/core";
import { schema } from "../../../core/src/db/index.js";
import { createApp } from "../app.js";

describe("drive file summary", () => {
  let db: ReturnType<typeof createTestDb>;
  let app: ReturnType<typeof createApp>;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let orgId: string;
  let driveId: string;
  let storageCalls: string[];

  beforeEach(async () => {
    db = createTestDb();
    owner = await createUser(db, { email: "summary-owner@example.com" });
    orgId = (await listUserOrgs(db, owner.user.id))[0].id;
    driveId = (await listDrives(db, orgId))[0].id;
    storageCalls = [];
    const storage = new MockS3Client();
    storage.listObjects = async () => {
      storageCalls.push("listObjects");
      throw new Error("The drive summary must not list storage objects");
    };
    app = createApp(db, storage);
  });

  afterEach(() => db.$client.close());

  async function addFile(path: string, targetDrive = driveId, isDeleted = false) {
    await db.insert(schema.files).values({
      path, driveId: targetDrive, isDeleted, size: 1,
      author: owner.user.id, createdAt: new Date(), modifiedAt: new Date(),
    }).run();
  }

  async function list(key = owner.apiKey, targetOrg = orgId) {
    return app.request(`/orgs/${targetOrg}/drives`, {
      headers: { Authorization: `Bearer ${key}` },
    });
  }

  async function summary() {
    const response = await list();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(storageCalls).toEqual([]);
    return body.drives.find((drive: { id: string }) => drive.id === driveId);
  }

  test("counts nested live files, excludes tombstones and folder markers, and caps at five", async () => {
    expect((await summary()).fileCountLowerBound).toBe(0);
    await addFile("/deleted.txt", driveId, true);
    await addFile("/folder/");
    for (let i = 0; i < 4; i++) await addFile(`/deep/${i}/nested/file.txt`);
    expect((await summary()).fileCountLowerBound).toBe(4);
    await addFile("/fifth.txt");
    expect((await summary()).fileCountLowerBound).toBe(5);
    db.$client.query("UPDATE files SET is_deleted = 1 WHERE drive_id = ? AND path = ?").run(driveId, "/fifth.txt");
    expect((await summary()).fileCountLowerBound).toBe(4);
    await db.transaction(async () => {
      for (let i = 0; i < 1000; i++) await addFile(`/more/${i}.txt`);
    });
    expect((await summary()).fileCountLowerBound).toBe(5);
  });

  test("the summary index skips 100,000 tombstones and folder markers before the limit", async () => {
    const insert = db.$client.prepare(
      "INSERT INTO files (path, drive_id, size, author, created_at, modified_at, is_deleted) VALUES (?, ?, 1, ?, 0, 0, ?)"
    );
    db.$client.transaction(() => {
      for (let i = 0; i < 50_000; i++) {
        insert.run(`/a-deleted/${i}.txt`, driveId, owner.user.id, 1);
        insert.run(`/b-marker/${i}/`, driveId, owner.user.id, 0);
      }
    })();
    for (let i = 0; i < 5; i++) await addFile(`/z-live/${i}.txt`);
    const compile = spyOn(db.$client, "query");
    let query: string | undefined;
    try {
      expect(await listDrivesForUser(db, orgId, owner.user.id)).toEqual([{
        id: driveId, name: "default", isDefault: true,
      }]);
      expect(compile.mock.calls.some(([sql]) => sql.includes('from "files"'))).toBe(false);
      expect((await summary()).fileCountLowerBound).toBe(5);
      query = compile.mock.calls.map(([sql]) => sql).find((sql) => sql.includes('from "files"'));
    } finally {
      compile.mockRestore();
    }
    expect(query).toBeDefined();
    const plan = db.$client.query(`EXPLAIN QUERY PLAN ${query}`).all(orgId, owner.user.id) as { detail: string }[];
    expect(plan.some(({ detail }) => detail.includes("SEARCH files USING COVERING INDEX idx_files_live_drive_path"))).toBe(true);
    expect(plan.some(({ detail }) => detail.includes("SCAN files"))).toBe(false);
    const index = db.$client.query("SELECT sql FROM sqlite_master WHERE name = 'idx_files_live_drive_path'").get() as { sql: string };
    expect(index.sql).toContain("WHERE is_deleted = 0 AND path NOT LIKE '%/'");
    db.$client.query("UPDATE files SET is_deleted = 1 WHERE drive_id = ? AND path LIKE '/z-live/%'").run(driveId);
    expect((await summary()).fileCountLowerBound).toBe(0);
  });

  test("keeps counts within each visible drive and requires org membership", async () => {
    const hidden = await createDrive(db, { orgId, name: "hidden" });
    for (let i = 0; i < 5; i++) await addFile(`/secret/${i}.txt`, hidden.id);
    await addFile("/visible.txt");
    const response = await list();
    expect((await response.json()).drives).toEqual([{
      id: driveId, name: "default", isDefault: true, fileCountLowerBound: 1,
    }]);
    const manageable = await app.request(`/orgs/${orgId}/drives?scope=manageable`, {
      headers: { Authorization: `Bearer ${owner.apiKey}` },
    });
    const hiddenDrive = (await manageable.json()).drives.find((drive: { id: string }) => drive.id === hidden.id);
    expect(hiddenDrive).toBeDefined();
    expect(hiddenDrive.fileCountLowerBound).toBeUndefined();

    await setDriveMember(db, { driveId: hidden.id, userId: owner.user.id, role: "viewer" });
    const visible = await (await list()).json();
    expect(visible.drives.find((drive: { id: string }) => drive.id === hidden.id).fileCountLowerBound).toBe(5);
    expect((await summary()).fileCountLowerBound).toBe(1);

    const outsider = await createUser(db, { email: "summary-outsider@example.com" });
    expect((await list(outsider.apiKey)).status).toBe(404);
    expect((await app.request(`/orgs/${orgId}/drives`)).status).toBe(401);
  });
});
