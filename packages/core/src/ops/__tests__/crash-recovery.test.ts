import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { createDatabase, schema } from "../../db/index.js";
import { LocalStorageAdapter } from "../../storage/local-adapter.js";
import { reconcileStorageIntents } from "../storage-intent.js";
import { dispatchOp } from "../index.js";
import { write } from "../write.js";
import { edit } from "../edit.js";
import { revert } from "../revert.js";
import { cp } from "../cp.js";
import { mv } from "../mv.js";
import { createTestContext } from "../../test-utils.js";

const CHILD = join(import.meta.dir, "fixtures", "crash-child.ts");

/** Run the child until its storage call has landed, then SIGKILL it. */
async function killMidOp(dbPath: string, root: string, scenario: string) {
  const child = Bun.spawn(["bun", CHILD, dbPath, root, scenario], { stdout: "pipe", stderr: "inherit" });
  let out = "";
  const reader = child.stdout.getReader();
  const dec = new TextDecoder();
  while (!out.includes("STORED")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`child exited before its storage call: ${out}`);
    out += dec.decode(value);
  }
  child.kill("SIGKILL");
  await child.exited;
  return JSON.parse(out.split("\n")[0]) as { orgId: string; driveId: string };
}

function head(db: ReturnType<typeof createDatabase>, driveId: string) {
  return db
    .select()
    .from(schema.fileVersions)
    .where(and(eq(schema.fileVersions.path, "/f.txt"), eq(schema.fileVersions.driveId, driveId)))
    .orderBy(desc(schema.fileVersions.version))
    .limit(1)
    .get();
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("crash between the storage call and the database commit", () => {
  for (const scenario of ["new", "overwrite"]) {
    test(`${scenario} file: boot reconcile records the stored bytes`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "afs-crash-"));
      try {
        const dbPath = join(dir, "db.sqlite");
        const root = join(dir, "store");
        const { orgId, driveId } = await killMidOp(dbPath, root, scenario);
        const db = createDatabase(dbPath);
        const s3 = new LocalStorageAdapter({ root });
        const key = `${orgId}/drives/${driveId}/f.txt`;
        expect(new TextDecoder().decode((await s3.getObject(key)).body)).toBe("new content, longer");
        // The crash window: the version row does not describe the bytes readers get.
        expect((await head(db, driveId))?.contentHash ?? null).toBe(scenario === "new" ? null : sha("old content"));

        expect(await reconcileStorageIntents({ db, s3 })).toBe(1);

        const h = (await head(db, driveId))!;
        expect(h.operation).toBe("write");
        expect(h.contentHash).toBe(sha("new content, longer"));
        expect(h.size).toBe("new content, longer".length);
        expect(h.version).toBe(scenario === "new" ? 1 : 2);
        // The local backend can revert to it: the handle is the content hash.
        expect(h.s3VersionId).toBe(sha("new content, longer"));
        expect(await db.search.documentContent({ path: "/f.txt", driveId })).toBe("new content, longer");
        expect(await db.select().from(schema.storageIntents).all()).toHaveLength(0);
        // A second pass has nothing left to do.
        expect(await reconcileStorageIntents({ db, s3 })).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20_000);
  }

  test("rm: boot reconcile records the delete and drops the search entry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "afs-crash-"));
    try {
      const dbPath = join(dir, "db.sqlite");
      const root = join(dir, "store");
      const { driveId } = await killMidOp(dbPath, root, "rm");
      const db = createDatabase(dbPath);
      const s3 = new LocalStorageAdapter({ root });
      expect((await head(db, driveId))?.operation).toBe("write");
      expect(await db.search.documentContent({ path: "/f.txt", driveId })).toBe("old content");

      expect(await reconcileStorageIntents({ db, s3 })).toBe(1);

      expect((await head(db, driveId))?.operation).toBe("delete");
      expect(await db.search.documentContent({ path: "/f.txt", driveId })).toBeNull();
      const file = await db.select().from(schema.files).where(eq(schema.files.driveId, driveId)).get();
      expect(file?.isDeleted).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  for (const scenario of ["rm-tombstoned", "mv-tombstoned"]) {
    test(`${scenario.replace("-tombstoned", "")}: a crash after the delete row commits still drops comments and stars`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "afs-crash-"));
      try {
        const dbPath = join(dir, "db.sqlite");
        const root = join(dir, "store");
        const { driveId } = await killMidOp(dbPath, root, scenario);
        const db = createDatabase(dbPath);
        const s3 = new LocalStorageAdapter({ root });
        const liveComments = () => db.select().from(schema.comments)
          .where(and(eq(schema.comments.driveId, driveId), eq(schema.comments.path, "/f.txt"), eq(schema.comments.isDeleted, false))).all();
        const stars = () => db.select().from(schema.favorites)
          .where(and(eq(schema.favorites.driveId, driveId), eq(schema.favorites.path, "/f.txt"))).all();
        // The crash window: the tombstone is in, the cleanup is not.
        expect((await head(db, driveId))?.operation).toBe("delete");
        expect(await stars()).toHaveLength(1);
        if (scenario === "rm-tombstoned") expect(await liveComments()).toHaveLength(1);

        expect(await reconcileStorageIntents({ db, s3 })).toBeGreaterThan(0);

        expect(await stars()).toHaveLength(0);
        if (scenario === "rm-tombstoned") expect(await liveComments()).toHaveLength(0);
        expect((await head(db, driveId))?.operation).toBe("delete");
        expect(await db.select().from(schema.storageIntents).all()).toHaveLength(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20_000);
  }
});

describe("legacy version rows without a content hash", () => {
  // Same length as "old content", so size alone cannot tell them apart.
  const NEW = "new content";
  type Ctx = Awaited<ReturnType<typeof createTestContext>>;
  const ops: Record<string, { target: string; run: (t: Ctx) => Promise<unknown> }> = {
    write: { target: "/f.txt", run: (t) => write(t.ctx, { path: "/f.txt", content: NEW }) },
    edit: { target: "/f.txt", run: (t) => edit(t.ctx, { path: "/f.txt", old_string: "old", new_string: "new" }) },
    revert: { target: "/f.txt", run: (t) => revert(t.ctx, { path: "/f.txt", version: 1 }) },
    cp: { target: "/f.txt", run: (t) => cp(t.ctx, { from: "/src.txt", to: "/f.txt" }) },
    mv: { target: "/f.txt", run: (t) => mv(t.ctx, { from: "/src.txt", to: "/f.txt" }) },
  };

  for (const [name, op] of Object.entries(ops)) {
    test(`${name}: an equal-length overwrite cut off before its commit is recorded`, async () => {
      const t = await createTestContext({ versioningEnabled: true });
      const { ctx, db, s3 } = t;
      if (name === "revert") {
        await write(ctx, { path: "/f.txt", content: NEW });
      }
      await write(ctx, { path: "/f.txt", content: "old content" });
      await write(ctx, { path: "/src.txt", content: NEW });
      // Rows from before content_hash existed.
      await db.update(schema.fileVersions).set({ contentHash: null }).run();

      const put = s3.putObject.bind(s3);
      const copy = s3.copyObject.bind(s3);
      const cutOff = () => { throw new Error("cut off before the commit"); };
      s3.putObject = async (...args) => { await put(...args); return cutOff(); };
      s3.copyObject = async (...args) => { await copy(...args); return cutOff(); };
      await expect(op.run(t)).rejects.toThrow("cut off");
      s3.putObject = put;
      s3.copyObject = copy;

      await reconcileStorageIntents({ db, s3 });

      const h = (await db.select().from(schema.fileVersions)
        .where(and(eq(schema.fileVersions.path, op.target), eq(schema.fileVersions.driveId, ctx.driveId)))
        .orderBy(desc(schema.fileVersions.version)).limit(1).get())!;
      expect(h.contentHash).toBe(sha(NEW));
      // The recorded handle reads back the bytes readers get.
      const viaHandle = await s3.getObject(`${ctx.orgId}/drives/${ctx.driveId}/f.txt`, h.s3VersionId);
      expect(new TextDecoder().decode(viaHandle.body)).toBe(NEW);
      expect(await db.select().from(schema.storageIntents).all()).toHaveLength(0);
    });
  }

  test("an untouched legacy row whose handle reads back the same bytes is left alone", async () => {
    const { ctx, db, s3 } = await createTestContext({ versioningEnabled: true });
    await write(ctx, { path: "/f.txt", content: "old content" });
    await db.update(schema.fileVersions).set({ contentHash: null }).run();
    const put = s3.putObject.bind(s3);
    s3.putObject = async () => { throw new Error("storage down"); };
    await expect(write(ctx, { path: "/f.txt", content: NEW })).rejects.toThrow("storage down");
    s3.putObject = put;

    await reconcileStorageIntents({ db, s3 });

    const versions = await db.select().from(schema.fileVersions).where(eq(schema.fileVersions.path, "/f.txt")).all();
    expect(versions).toHaveLength(1);
  });
});

describe("storage intents in a live process", () => {
  test("a committed write leaves no intent; a failed one leaves its intent for the sweep", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await write(ctx, { path: "/a.txt", content: "a" });
    expect(await db.select().from(schema.storageIntents).all()).toHaveLength(0);

    const put = s3.putObject.bind(s3);
    s3.putObject = async (...args) => {
      await put(...args);
      throw new Error("timeout after the store applied it");
    };
    await expect(write(ctx, { path: "/a.txt", content: "b" })).rejects.toThrow("timeout");
    expect(await db.select().from(schema.storageIntents).all()).toHaveLength(1);
    // Too young for the timed sweep.
    expect(await reconcileStorageIntents({ db, s3 }, { olderThanMs: 60_000 })).toBe(0);
    expect(await reconcileStorageIntents({ db, s3 })).toBe(1);
    const h = (await db.select().from(schema.fileVersions).orderBy(desc(schema.fileVersions.version)).limit(1).get())!;
    expect(h.version).toBe(2);
    expect(h.contentHash).toBe(sha("b"));
  });
});

describe("paths that storage never accepts", () => {
  const ops: Record<string, Record<string, unknown>> = {
    write: { path: "/./a.txt", content: "x" },
    append: { path: "/./a.txt", content: "x" },
    edit: { path: "/./a.txt", old_string: "old", new_string: "new" },
    revert: { path: "/./a.txt", version: 1 },
    rm: { path: "/./a.txt" },
    cp: { from: "/src.txt", to: "/./a.txt" },
    mv: { from: "/src.txt", to: "/x/../a.txt" },
    "upload-finish": { path: "/./a.txt", size: 1 },
  };

  for (const [op, args] of Object.entries(ops)) {
    test(`${op} refuses a dot segment without leaving an intent`, async () => {
      const root = mkdtempSync(join(tmpdir(), "afs-dots-"));
      try {
        const { ctx, db, s3 } = await createTestContext();
        const params = { ...args };
        if (op === "upload-finish") {
          // Only S3 takes uploads. The mock takes any key, so the op itself must refuse.
          const { uploadId } = (await dispatchOp(ctx, "upload-start", { path: "/./a.txt", size: 1 })) as { uploadId: string };
          s3.uploadPart(`${ctx.orgId}/drives/${ctx.driveId}/./a.txt`, uploadId, 1, "x");
          params.uploadId = uploadId;
        } else {
          ctx.s3 = new LocalStorageAdapter({ root });
          await write(ctx, { path: "/src.txt", content: "old content" });
          // A version from before storage refused such a path, so revert gets past its lookup.
          if (op === "revert") await db.update(schema.fileVersions).set({ path: "/./a.txt" }).run();
        }

        await expect(dispatchOp(ctx, op, params)).rejects.toThrow("'.' or '..' segments");
        expect(await db.select().from(schema.storageIntents).all()).toHaveLength(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("the sweep removes an old row for such a path and keeps one that storage failed on", async () => {
    const root = mkdtempSync(join(tmpdir(), "afs-dots-"));
    try {
      const { ctx, db } = await createTestContext();
      const s3 = new LocalStorageAdapter({ root });
      const row = { orgId: ctx.orgId, driveId: ctx.driveId, author: ctx.userId, op: "cp" as const, createdAt: new Date(0) };
      await db.insert(schema.storageIntents).values([
        { ...row, path: "/./a.png" },
        { ...row, path: "/x/../b.png" },
        { ...row, path: "/ok.png" },
      ]).run();
      const get = s3.getObject.bind(s3);
      s3.getObject = async (key, ...rest) => {
        if (key.endsWith("/ok.png")) throw new Error("storage down");
        return get(key, ...rest);
      };

      const lines: string[] = [];
      expect(await reconcileStorageIntents({ db, s3 }, { log: (l) => lines.push(l) })).toBe(2);

      expect((await db.select().from(schema.storageIntents).all()).map((r) => r.path)).toEqual(["/ok.png"]);
      expect(lines).toEqual([
        "storage intent cp /./a.png: removed, storage never accepts this path",
        "storage intent cp /x/../b.png: removed, storage never accepts this path",
        "storage intent cp /ok.png: not settled (will retry): storage down",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
