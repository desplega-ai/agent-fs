import { describe, expect, test } from "bun:test";
import { desc, eq, sql } from "drizzle-orm";
import { ConstraintError, isUniqueViolation, TransactionClosedError } from "@/storage";
import { creationOrder, schema, type DB } from "../index.js";
import { createTestContext, createTestDb } from "../../test-utils.js";

// What ops rely on from the storage layer. `bun run test` runs this on SQLite,
// `bun run test:postgres` runs the same file on Postgres.

const user = (id: string, email = `${id}@example.com`) => ({ id, email, apiKeyHash: id, createdAt: new Date(1_700_000_000_000) });
const userIds = async (db: DB) => (await db.select({ id: schema.users.id }).from(schema.users).orderBy(schema.users.id).all()).map((u) => u.id);

/** A promise that the test settles. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe("transactions", () => {
  test("a statement of another request neither joins an open transaction nor sees its rows", async () => {
    const db = createTestDb();
    const inside = gate();
    const finish = gate();
    const failing = db.transaction(async (tx) => {
      await tx.insert(schema.users).values(user("rolled-back")).run();
      inside.open();
      await finish.opened;
      throw new Error("undo");
    });
    await inside.opened;
    const seen = userIds(db);
    const written = db.insert(schema.users).values(user("other-request")).run();
    // Long enough for an unprotected statement to reach the shared connection.
    await Bun.sleep(20);
    finish.open();
    await expect(failing).rejects.toThrow("undo");
    await written;
    expect(await seen).not.toContain("rolled-back");
    // It must outlive the rollback it had nothing to do with.
    expect(await userIds(db)).toEqual(["other-request"]);
  });

  test("a transaction of another request does not nest in an open one", async () => {
    const db = createTestDb();
    const inside = gate();
    const finish = gate();
    const failing = db.transaction(async (tx) => {
      await tx.insert(schema.users).values(user("a")).run();
      inside.open();
      await finish.opened;
      throw new Error("undo");
    });
    await inside.opened;
    const other = db.transaction((tx) => tx.insert(schema.users).values(user("b")).run());
    await Bun.sleep(20);
    finish.open();
    await expect(failing).rejects.toThrow("undo");
    await other;
    expect(await userIds(db)).toEqual(["b"]);
  });

  test.each([{}, { snapshot: true }])("read, then write: parallel transactions lose no update (%j)", async (options) => {
    const db = createTestDb();
    await db.insert(schema.users).values(user("counter", "0")).run();
    let commits = 0;
    const increment = () =>
      db.transaction(async (tx) => {
        // Postgres runs a callback again after a lost race. Only the run that commits counts.
        tx.afterCommit(() => void commits++);
        const { email } = (await tx.select().from(schema.users).where(eq(schema.users.id, "counter")).get())!;
        await Bun.sleep(1);
        await tx.update(schema.users).set({ email: String(Number(email) + 1) }).where(eq(schema.users.id, "counter")).run();
      }, options);
    await Promise.all(Array.from({ length: 12 }, increment));
    expect((await db.select().from(schema.users).get())!.email).toBe("12");
    expect(commits).toBe(12);
  });

  test("two transactions that each read what the other writes do not both commit on stale rows", async () => {
    const db = createTestDb();
    await db.insert(schema.users).values([user("x"), user("y")]).run();
    // Each removes itself only while the other exists, so one must stay.
    const leave = (id: string) =>
      db.transaction(async (tx) => {
        if ((await userIds(tx)).length < 2) return;
        await Bun.sleep(5);
        await tx.delete(schema.users).where(eq(schema.users.id, id)).run();
      });
    await Promise.all([leave("x"), leave("y")]);
    expect(await userIds(db)).toHaveLength(1);
  });

  test("returns the callback's value, and a nested one rolls back alone", async () => {
    const db = createTestDb();
    const value = await db.transaction(async (tx) => {
      await tx.insert(schema.users).values(user("outer")).run();
      await tx.transaction(async (inner) => {
        await inner.insert(schema.users).values(user("inner")).run();
        await inner.insert(schema.users).values(user("inner")).run();
      }).catch(() => {});
      await tx.insert(schema.users).values(user("later")).run();
      return 42;
    });
    expect(value).toBe(42);
    expect(await userIds(db)).toEqual(["later", "outer"]);
  });

  test("a joined call is part of the open transaction, and a transaction of its own outside one", async () => {
    const db = createTestDb();
    await db.transaction(async (tx) => {
      await tx.transaction(async (inner) => {
        await inner.insert(schema.users).values(user("joined")).run();
      }, { join: true });
      // No savepoint: a caught failure does not roll the joined rows back on their own.
      await tx.transaction(async () => { throw new Error("no"); }, { join: true }).catch(() => {});
    });
    await db.transaction(async (tx) => {
      await tx.insert(schema.users).values(user("alone")).run();
      throw new Error("no");
    }, { join: true }).catch(() => {});
    expect(await userIds(db)).toEqual(["joined"]);
  });

  test("a failed statement fails the transaction even when the callback catches it", async () => {
    const db = createTestDb();
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(schema.users).values(user("a")).run();
        await tx.insert(schema.users).values(user("a", "second@example.com")).run().catch(() => {});
      })
    ).rejects.toThrow("UNIQUE constraint failed: users.id");
    expect(await userIds(db)).toEqual([]);
  });

  test("statements started side by side in one transaction all belong to it", async () => {
    const db = createTestDb();
    await expect(
      db.transaction(async (tx) => {
        await Promise.all(["a", "b", "c"].map((id) => tx.insert(schema.users).values(user(id)).run()));
        throw new Error("undo");
      })
    ).rejects.toThrow("undo");
    expect(await userIds(db)).toEqual([]);
  });

  test("work left behind by a rolled-back transaction does not run on its own", async () => {
    const db = createTestDb();
    let late!: Promise<unknown>;
    await db.transaction(async (tx) => {
      late = Bun.sleep(10).then(() => tx.insert(schema.users).values(user("late")).run());
      late.catch(() => {});
      throw new Error("undo");
    }).catch(() => {});
    await expect(late).rejects.toBeInstanceOf(TransactionClosedError);
    expect(await userIds(db)).toEqual([]);
  });

  test("afterCommit runs once per commit, outside the transaction, and never after a rollback", async () => {
    const db = createTestDb();
    const seen: string[][] = [];
    const ran = gate();
    await db.transaction(async (tx) => {
      await tx.insert(schema.users).values(user("a")).run();
      tx.afterCommit(async () => {
        seen.push(await userIds(db));
        ran.open();
      });
      await tx.transaction(async (inner) => {
        inner.afterCommit(() => void seen.push(["nested rollback"]));
        throw new Error("undo");
      }).catch(() => {});
      expect(seen).toEqual([]);
    });
    await db.transaction(async (tx) => {
      tx.afterCommit(() => void seen.push(["rollback"]));
      throw new Error("undo");
    }).catch(() => {});
    await ran.opened;
    expect(seen).toEqual([["a"]]);
  });
});

describe("statements", () => {
  test("constraint violations carry the same error on both engines", async () => {
    const { db, driveId, orgId } = await createTestContext();
    const failure = (run: Promise<unknown>) => run.then(() => undefined, (error: unknown) => error as ConstraintError);
    await db.insert(schema.users).values(user("a")).run();

    const unique = await failure(db.insert(schema.users).values(user("a", "second@example.com")).run());
    expect(unique).toMatchObject({ kind: "unique", message: "UNIQUE constraint failed: users.id" });
    expect(isUniqueViolation(unique, "users")).toBe(true);
    expect(isUniqueViolation(unique, "orgs")).toBe(false);

    const favorite = { userId: "a", driveId, path: "/a.md", kind: "file" as const, createdAt: new Date() };
    await db.insert(schema.favorites).values(favorite).run();
    const composite = await failure(db.insert(schema.favorites).values(favorite).run());
    expect(composite).toBeInstanceOf(ConstraintError);
    expect(composite!.message).toStartWith("UNIQUE constraint failed: favorites.");

    expect(await failure(db.insert(schema.orgMembers).values({ orgId, userId: "nobody", role: "admin" }).run()))
      .toMatchObject({ kind: "foreign-key", message: "FOREIGN KEY constraint failed" });
    expect(await failure(db.run(sql`INSERT INTO users (id, email, created_at) VALUES ('b', 'b@example.com', 1)`)))
      .toMatchObject({ kind: "not-null", message: "NOT NULL constraint failed: users.api_key_hash" });
  });

  test("values read back as they were written", async () => {
    const { db, driveId, userId } = await createTestContext();
    const createdAt = new Date(1_700_000_001_000);
    const written = {
      path: "/quote'\"\\ é \u{1F600}\n%_.md", driveId, version: 3_000_000_000, s3VersionId: "v", author: userId,
      operation: "write" as const, message: null, diffSummary: "", size: 5_000_000_000, createdAt,
    };
    const inserted = await db.insert(schema.fileVersions).values(written).returning().get();
    expect(inserted).toMatchObject(written);
    expect(await db.select().from(schema.fileVersions).where(eq(schema.fileVersions.path, written.path)).get()).toEqual(inserted);
    expect(await db.get<unknown>(sql`SELECT size, is_default AS "isDefault", message FROM file_versions JOIN drives ON drives.id = drive_id`))
      .toEqual({ size: 5_000_000_000, isDefault: 1, message: null });
  });

  test("get gives undefined for no row, and run reports the changed rows", async () => {
    const db = createTestDb();
    await db.insert(schema.users).values([user("a"), user("b")]).run();
    expect(await db.select().from(schema.users).where(eq(schema.users.id, "c")).get()).toBeUndefined();
    expect(await db.get(sql`SELECT id FROM users WHERE id = 'c'`)).toBeUndefined();
    expect((await db.update(schema.users).set({ displayName: "x" }).run()).changes).toBe(2);
    expect((await db.delete(schema.users).where(eq(schema.users.id, "a")).run()).changes).toBe(1);
    expect((await db.delete(schema.users).where(eq(schema.users.id, "a")).run()).changes).toBe(0);
  });

  test("an insert on conflict updates the row", async () => {
    const { db, orgId, userId } = await createTestContext();
    await db.insert(schema.orgMembers).values({ orgId, userId, role: "viewer" })
      .onConflictDoUpdate({ target: [schema.orgMembers.orgId, schema.orgMembers.userId], set: { role: "editor" } }).run();
    expect((await db.select().from(schema.orgMembers).all()).map((member) => member.role)).toEqual(["editor"]);
  });

  test("like, hasPrefix and oneOf match literally, ignoring only ASCII case", async () => {
    const db = createTestDb();
    const paths = ["/a_b/x", "/aXb/x", "/A_B/y", "/50%/x", "/500/x", "/back\\slash/x", "/backXslash/x", "/É/x", "/é/x", "/it's \"q\", {1}"];
    await db.insert(schema.users).values(paths.map((path, i) => user(`u${i}`, path))).run();
    const matching = async (where: ReturnType<DB["like"]>) =>
      (await db.select({ path: schema.users.email }).from(schema.users).where(where).orderBy(schema.users.id).all()).map((row) => row.path);
    const { email } = schema.users;

    expect(await matching(db.hasPrefix(email, "/a_b/"))).toEqual(["/a_b/x", "/A_B/y"]);
    expect(await matching(db.hasPrefix(email, "/50%/"))).toEqual(["/50%/x"]);
    expect(await matching(db.hasPrefix(email, "/back\\"))).toEqual(["/back\\slash/x"]);
    expect(await matching(db.hasPrefix(email, "/É"))).toEqual(["/É/x"]);
    expect(await matching(db.hasPrefix(email, ""))).toEqual(paths);
    expect(await matching(db.like(email, "%\\%%"))).toEqual(["/50%/x"]);
    expect(await matching(db.like(email, "/_50"))).toEqual([]);
    expect(await matching(db.oneOf(email, ["/50%/x", "/back\\slash/x", '/it\'s "q", {1}', "none"])))
      .toEqual(["/50%/x", "/back\\slash/x", '/it\'s "q", {1}']);
    expect(await matching(db.oneOf(email, []))).toEqual([]);
  });

  test("text sorts by code point, and rows made in the same second keep their order", async () => {
    const { db, orgId, driveId, userId } = await createTestContext();
    await db.insert(schema.users).values(["b", "B", "_", "a", "Z", "é", "-"].map((id) => user(`s${id}`))).run();
    expect((await userIds(db)).filter((id) => /^s.$/.test(id))).toEqual(["s-", "sB", "sZ", "s_", "sa", "sb", "sé"]);

    const createdAt = new Date(1_700_000_000_000);
    const ids = ["m", "a", "z", "k"];
    for (const id of ids) {
      await db.insert(schema.events).values({ id, orgId, type: "file_write", actor: userId, resourceType: "file", resourceId: driveId, createdAt }).run();
    }
    const read = (order: ReturnType<typeof desc>) =>
      db.select({ id: schema.events.id }).from(schema.events).where(db.oneOf(schema.events.id, ids)).orderBy(order).all();
    expect((await read(desc(creationOrder(schema.events)))).map((row) => row.id)).toEqual([...ids].reverse());
  });
});

describe("keyword search", () => {
  async function corpus(documents: Record<string, string>) {
    const { db, orgId, driveId } = await createTestContext();
    for (const [path, content] of Object.entries(documents)) await db.search.putDocument({ driveId, path, content });
    const find = async (pattern: string, options: { pathPrefix?: string } = {}) =>
      (await db.search.keywordSearch({ pattern, driveId, ...options })).map((hit) => hit.path).sort();
    return { db, orgId, driveId, find };
  }

  test("FTS5's query language gives the same matches", async () => {
    const { find } = await corpus({
      "/both.md": "The error budget is spent",
      "/error.md": "An ERROR: disk full. Budgets come later",
      "/far.md": "error in the yearly budget",
      "/accent.md": "Résumé of the café",
      "/code.ts": "const foo_bar = fooBar(foo-bar);",
    });
    const cases: [string, string[]][] = [
      ["error", ["/both.md", "/error.md", "/far.md"]],
      ["error budget", ["/both.md", "/far.md"]],
      ["error AND budget", ["/both.md", "/far.md"]],
      ['"error budget"', ["/both.md"]],
      ["error + budget", ["/both.md"]],
      ["budget*", ["/both.md", "/error.md", "/far.md"]],
      ["error NOT budget", ["/error.md"]],
      ["cafe OR disk", ["/accent.md", "/error.md"]],
      ["(cafe OR disk) AND error", ["/error.md"]],
      ["resume", ["/accent.md"]],
      ["^error", ["/far.md"]],
      ["content : disk", ["/error.md"]],
      ["foo_bar", ["/code.ts"]],
      ["foobar", ["/code.ts"]],
      ['"foo-bar"', ["/code.ts"]],
      ['"--"', []],
      ["nothing", []],
    ];
    for (const [pattern, paths] of cases) expect([pattern, await find(pattern)]).toEqual([pattern, paths]);
  });

  test("a prefix matches the words of a document and nothing else", async () => {
    // Postgres marks each document with its drive, in words of its own. The second one is held in parts.
    const { find } = await corpus({ "/a.md": "hello zebra", "/long.md": `hello zebra ${"filler ".repeat(5_000)}` });
    for (const letter of "abcdefgijklmnopqrstuvwxy0123456789") {
      expect([letter, await find(`${letter}*`)]).toEqual([letter, letter === "f" ? ["/long.md"] : []]);
    }
    expect(await find("zebra NOT (w* OR s*)")).toEqual(["/a.md", "/long.md"]);
  });

  // Postgres keeps 256 positions of a word in one tsvector.
  test.each([254, 255, 256, 257, 300, 2_000])("a phrase is found after %d repeats of its first word", async (repeats) => {
    const { find } = await corpus({ "/a.log": `${"error ok ".repeat(repeats)}error timeout reached` });
    expect(await find('"error timeout"')).toEqual(["/a.log"]);
    expect(await find('"timeout reached"')).toEqual(["/a.log"]);
    expect(await find('"ok timeout"')).toEqual([]);
  });

  test("a malformed pattern throws FTS5's message", async () => {
    const { find } = await corpus({ "/a.md": "text" });
    const messages: [string, string][] = [
      ["", 'fts5: syntax error near ""'],
      ["AND", 'fts5: syntax error near "AND"'],
      ["(text", 'fts5: syntax error near ""'],
      ["foo-bar", "no such column: bar"],
      ["a.b", 'fts5: syntax error near "."'],
      ['"open', "unterminated string"],
      ["body:text", "no such column: body"],
    ];
    for (const [pattern, message] of messages) {
      const error = await find(pattern).then(() => "no error", (e: Error) => e.message);
      expect([pattern, error]).toEqual([pattern, message]);
    }
  });

  test("a result has a path, a marked snippet and a negative rank, best first", async () => {
    const { db, driveId } = await corpus({
      "/often.md": `needle ${"needle filler ".repeat(5)}${"words ".repeat(20)}`,
      "/once.md": `needle ${"words ".repeat(120)}`,
    });
    const hits = await db.search.keywordSearch({ pattern: "needle", driveId });
    expect(hits.map((hit) => hit.path)).toEqual(["/often.md", "/once.md"]);
    expect(hits[1].snippet).toStartWith("<b>needle</b> words words");
    expect(hits[1].snippet).toEndWith("...");
    expect(hits[0].rank).toBeLessThan(hits[1].rank);
    expect(hits[1].rank).toBeLessThan(0);
  });

  test("a search stays in its drive and under its path prefix", async () => {
    const { db, driveId, find } = await corpus({ "/docs/a.md": "shared", "/docs2/b.md": "shared", "/Docs/c.md": "shared" });
    await db.search.putDocument({ driveId: "other", path: "/docs/secret.md", content: "shared" });
    expect(await find("shared")).toEqual(["/Docs/c.md", "/docs/a.md", "/docs2/b.md"]);
    expect(await find("shared", { pathPrefix: "/docs/" })).toEqual(["/docs/a.md"]);
    expect((await db.search.keywordSearch({ pattern: "shared", driveId: "other" })).map((hit) => hit.path)).toEqual(["/docs/secret.md"]);
    expect(await db.search.documentContent({ driveId, path: "/docs/secret.md" })).toBeNull();
  });

  test("replacing or deleting a document changes the index with the surrounding transaction", async () => {
    const { db, driveId, find } = await corpus({ "/a.md": "before" });
    await db.transaction(async (tx) => {
      await tx.search.putDocument({ driveId, path: "/a.md", content: "undone" });
      throw new Error("undo");
    }).catch(() => {});
    expect(await find("before")).toEqual(["/a.md"]);
    await db.search.putDocument({ driveId, path: "/a.md", content: "after" });
    expect([await find("before"), await find("after")]).toEqual([[], ["/a.md"]]);
    expect(await db.search.documentContent({ driveId, path: "/a.md" })).toBe("after");
    await db.search.deleteDocument({ driveId, path: "/a.md" });
    expect(await find("after")).toEqual([]);
  });

  test("a document of several megabytes is searchable from start to end", async () => {
    // Postgres holds 1 MB per tsvector, so it stores this one in parts.
    const words = Array.from({ length: 250_000 }, (_, i) => `w${i}`);
    words[10] = "firstneedle";
    words[249_990] = "lastneedle";
    const { db, driveId, find } = await corpus({ "/big.log": words.join(" "), "/small.md": "firstneedle" });
    expect(await find("lastneedle")).toEqual(["/big.log"]);
    expect(await find("firstneedle AND lastneedle")).toEqual(["/big.log"]);
    expect(await find("firstneedle NOT lastneedle")).toEqual(["/small.md"]);
    expect(await find('"w249988 w249989 lastneedle w249991"')).toEqual(["/big.log"]);
    const [hit] = await db.search.keywordSearch({ pattern: "lastneedle", driveId });
    expect(hit.snippet).toContain("<b>lastneedle</b>");
    await db.search.deleteDocument({ driveId, path: "/big.log" });
    expect(await find("lastneedle")).toEqual([]);
  }, 30_000);

  test("no more than 50 results, the best ones", async () => {
    const documents = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`/${i}.md`, `common ${"filler ".repeat(i)}`]));
    const { db, driveId } = await corpus(documents);
    const hits = await db.search.keywordSearch({ pattern: "common", driveId });
    expect(hits.map((hit) => hit.path)).toEqual(Array.from({ length: 50 }, (_, i) => `/${i}.md`));
  });
});

describe("vector search", () => {
  /** A unit vector at `angle` from the query [1, 0, 0, …]. */
  function at(angle: number): Float32Array {
    const vector = new Float32Array(768);
    vector[0] = Math.cos(angle);
    vector[1] = Math.sin(angle);
    return vector;
  }

  test("finds the nearest live chunks of one drive", async () => {
    const { db, orgId, driveId, userId } = await createTestContext();
    const now = new Date();
    await db.insert(schema.drives).values({ id: "other", orgId, name: "other", createdAt: now }).run();
    const chunk = async (path: string, angle: number, options: { drive?: string; deleted?: boolean } = {}) => {
      const drive = options.drive ?? driveId;
      await db.insert(schema.files).values({ path, driveId: drive, size: 1, author: userId, createdAt: now, modifiedAt: now, isDeleted: options.deleted ?? false }).run();
      const { id } = await db.insert(schema.contentChunks)
        .values({ filePath: path, driveId: drive, chunkIndex: 0, content: path, charOffset: 0, tokenCount: 1 }).returning().get();
      await db.search.insertVectors([{ chunkId: id, driveId: drive, vector: at(angle) }]);
      return id;
    };
    const far = await chunk("/far.md", 1);
    const near = await chunk("/near.md", 0.1);
    const middle = await chunk("/middle.md", 0.5);
    await chunk("/deleted.md", 0.01, { deleted: true });
    await chunk("/foreign.md", 0.02, { drive: "other" });
    const nearest = (k: number, excludedPaths: string[] = []) => db.search.nearestChunks({ query: at(0), driveId, excludedPaths, k });

    const hits = await nearest(10);
    expect(hits.map((hit) => hit.chunk_id)).toEqual([near, middle, far]);
    // The L2 distance between unit vectors.
    expect(hits[0].distance).toBeCloseTo(2 * Math.sin(0.05), 5);
    expect((await nearest(1)).map((hit) => hit.chunk_id)).toEqual([near]);
    expect((await nearest(2, ["/near.md"])).map((hit) => hit.chunk_id)).toEqual([middle, far]);

    await db.transaction(async (tx) => {
      await tx.search.deleteVectors([near, middle]);
      throw new Error("undo");
    }).catch(() => {});
    expect(await nearest(10)).toHaveLength(3);
    await db.search.deleteVectors([near, middle]);
    expect((await nearest(10)).map((hit) => hit.chunk_id)).toEqual([far]);
  });
});
