import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, schema } from "../../db/index.js";
import { subscribeDrive, type DriveEvent } from "../../events/bus.js";
import { createUser } from "../../identity/users.js";
import { listUserOrgs } from "../../identity/orgs.js";
import { listDrives } from "../../identity/drives.js";
import type { EmbeddingProvider } from "../../search/embeddings/provider.js";
import { LocalStorageAdapter } from "../../storage/local-adapter.js";
import { append } from "../append.js";
import { edit } from "../edit.js";
import { revert } from "../revert.js";
import { rm } from "../rm.js";
import { clearSearchData } from "../search-index.js";
import { reconcileStorageIntents } from "../storage-intent.js";
import type { OpContext } from "../types.js";
import { getHeadVersionRow } from "../versioning.js";
import { write, writeRaw } from "../write.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "afs-commits-"));
  dirs.push(dir);
  const dbPath = join(dir, "db.sqlite");
  const db = createDatabase(dbPath);
  const { user } = await createUser(db, { email: "commits@example.com" });
  const orgId = (await listUserOrgs(db, user.id))[0].id;
  const driveId = (await listDrives(db, orgId))[0].id;
  const ctx: OpContext = { db, s3: new LocalStorageAdapter({ root: join(dir, "store") }), orgId, driveId, userId: user.id };
  const raw = (db as unknown as { $client: Database }).$client;
  raw.exec("PRAGMA wal_autocheckpoint=0;");

  /** Commits `op` made: a commit frame in the WAL has the database size at byte 4 of its header. */
  async function commits(op: () => Promise<unknown>): Promise<number> {
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    await op();
    const wal = readFileSync(`${dbPath}-wal`);
    const pageSize = wal.readUInt32BE(8);
    let n = 0;
    for (let at = 32; at + 24 <= wal.length; at += 24 + pageSize) if (wal.readUInt32BE(at + 4) !== 0) n++;
    return n;
  }
  return { ctx, db, raw, dbPath, commits };
}

function fakeProvider(onEmbed: (text: string) => Promise<void>): EmbeddingProvider {
  return {
    name: "fake",
    dimensions: 768,
    embedQuery: async () => new Array(768).fill(1),
    embedDocuments: async (texts) => {
      await onEmbed(texts.join());
      return texts.map(() => new Array(768).fill(1));
    },
  };
}

const status = async (ctx: OpContext, path: string) =>
  (await ctx.db.select({ s: schema.files.embeddingStatus }).from(schema.files).where(eq(schema.files.path, path)).get())?.s;

async function until(done: () => Promise<boolean>) {
  for (let i = 0; i < 400 && !(await done()); i++) await Bun.sleep(5);
  expect(await done()).toBe(true);
}

describe("commits per write", () => {
  // Every commit is an fsync on the event loop: one for the storage intent, one for everything after the storage call.
  test("write, edit, append and revert commit twice", async () => {
    const { ctx, commits } = await setup();
    const bytes = new TextEncoder().encode("raw text");
    expect(await commits(() => write(ctx, { path: "/a.md", content: "one" }))).toBe(2);
    expect(await commits(() => write(ctx, { path: "/a.md", content: "two" }))).toBe(2);
    expect(await commits(() => writeRaw(ctx, { path: "/raw.txt", bytes }))).toBe(2);
    expect(await commits(() => edit(ctx, { path: "/a.md", old_string: "two", new_string: "three" }))).toBe(2);
    expect(await commits(() => append(ctx, { path: "/a.md", content: " four" }))).toBe(2);
    expect(await commits(() => revert(ctx, { path: "/a.md", version: 1 }))).toBe(2);
  });

  test("an overwrite with an embedding provider commits twice, and the job once more", async () => {
    const { ctx, raw, commits } = await setup();
    // With the column indexed, writing the same status again is a commit of its own.
    raw.exec("CREATE INDEX test_files_status ON files(embedding_status)");
    let hold = Promise.resolve();
    ctx.embeddingProvider = fakeProvider(() => hold);
    await write(ctx, { path: "/a.md", content: "one" });
    await until(async () => (await status(ctx, "/a.md")) === "indexed");
    let release = () => {};
    hold = new Promise<void>((resolve) => (release = resolve));
    expect(await commits(() => write(ctx, { path: "/a.md", content: "two" }))).toBe(2);
    expect(await status(ctx, "/a.md")).toBe("pending");
    expect(await commits(async () => {
      release();
      await until(async () => (await status(ctx, "/a.md")) === "indexed");
    })).toBe(1);
  });

  test("rm does not commit once per embedded chunk", async () => {
    const { ctx, db, raw, commits } = await setup();
    await write(ctx, { path: "/a.md", content: "one" });
    const vector = raw.prepare("INSERT INTO chunk_vectors(chunk_id, embedding) VALUES (?, ?)");
    for (let i = 0; i < 20; i++) {
      const { id } = await db.insert(schema.contentChunks)
        .values({ filePath: "/a.md", driveId: ctx.driveId, chunkIndex: i, content: "c", charOffset: 0, tokenCount: 1 })
        .returning({ id: schema.contentChunks.id }).get();
      vector.run(id, new Float32Array(768).fill(0.1));
    }
    // The intent, the tombstone with the search data, the end of the intent.
    expect(await commits(() => rm(ctx, { path: "/a.md" }))).toBe(3);
    expect(raw.query("SELECT count(*) AS n FROM chunk_vectors").get()).toEqual({ n: 0 });
  });
});

describe("a write whose index step fails", () => {
  test("records nothing, publishes nothing, and the sweep settles it", async () => {
    const { ctx, db, raw } = await setup();
    await write(ctx, { path: "/a.md", content: "one" });
    const events: DriveEvent[] = [];
    const unsubscribe = subscribeDrive(ctx.driveId, (event) => events.push(event));
    try {
      raw.exec("CREATE TRIGGER no_index BEFORE INSERT ON files_fts_docs BEGIN SELECT RAISE(ABORT, 'index down'); END;");
      await expect(write(ctx, { path: "/a.md", content: "two" })).rejects.toThrow("index down");
      expect((await getHeadVersionRow(ctx, "/a.md"))?.version).toBe(1);
      expect(await db.search.documentContent({ path: "/a.md", driveId: ctx.driveId })).toBe("one");
      expect(events).toEqual([]);
      expect(await db.select().from(schema.storageIntents).all()).toHaveLength(1);

      raw.exec("DROP TRIGGER no_index;");
      expect(await reconcileStorageIntents({ db, s3: ctx.s3 })).toBe(1);
      expect((await getHeadVersionRow(ctx, "/a.md"))?.version).toBe(2);
      expect(await db.search.documentContent({ path: "/a.md", driveId: ctx.driveId })).toBe("two");
      expect(await db.select().from(schema.storageIntents).all()).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });
});

test("a write that rolls back leaves no embedding job behind", async () => {
  const { ctx, db, raw } = await setup();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const embedded: string[] = [];
  ctx.embeddingProvider = fakeProvider(async (text) => {
    embedded.push(text);
    if (text.startsWith("busy")) await held;
  });
  await write(ctx, { path: "/a.md", content: "first" });
  await until(async () => (await status(ctx, "/a.md")) === "indexed");
  // Every embedding slot is taken, so a job of the failed write would still wait when the retry reuses its version.
  await write(ctx, { path: "/busy1.md", content: "busy 1" });
  await write(ctx, { path: "/busy2.md", content: "busy 2" });

  raw.exec("CREATE TRIGGER no_settle BEFORE DELETE ON storage_intents BEGIN SELECT RAISE(ABORT, 'settle down'); END;");
  await expect(write(ctx, { path: "/a.md", content: "rolled back" })).rejects.toThrow("settle down");
  raw.exec("DROP TRIGGER no_settle;");
  await write(ctx, { path: "/a.md", content: "retry" });
  release();
  await until(async () => (await status(ctx, "/a.md")) === "indexed");
  expect(embedded).toContain("retry");
  expect(embedded).not.toContain("rolled back");
  expect(await db.select({ c: schema.contentChunks.content }).from(schema.contentChunks)
    .where(eq(schema.contentChunks.filePath, "/a.md")).all()).toEqual([{ c: "retry" }]);
});

test("clearing search data waits for another connection's write lock", async () => {
  const { ctx, dbPath } = await setup();
  await write(ctx, { path: "/a.md", content: "one" });
  const holder = Bun.spawn(["bun", "-e", `
    const db = new (require("bun:sqlite").Database)(${JSON.stringify(dbPath)});
    db.exec("BEGIN IMMEDIATE"); console.log("held"); Bun.sleepSync(300); db.exec("COMMIT");
  `], { stdout: "pipe" });
  await holder.stdout.getReader().read();
  // "image" is the kind that starts with a read; cp, mv and a PDF write call it after their version row.
  await clearSearchData(ctx, "/a.md", "image");
  expect(await holder.exited).toBe(0);
});
