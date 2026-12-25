import { describe, expect, spyOn, test } from "bun:test";
import type { DB } from "../../db/index.js";
import type { EmbeddingProvider } from "../../search/embeddings/provider.js";
import { prepareEmbeddingMigration, prepareHtmlTextRefresh, runPendingEmbeddings } from "../../search/embedding-migration.js";
import { createTestContext, onPostgres, rawDb, type MockS3Client } from "../../test-utils.js";
import { dispatchOp } from "../index.js";
import { pathLockSize } from "../path-lock.js";
import type { OpContext } from "../types.js";
import { getS3Key } from "../versioning.js";
import { writeRaw } from "../write.js";

// An HTML page is indexed as the text a reader sees, and a page that declares
// `noindex` stays out of search.

const page = (body: string, head = "") => `<!doctype html>
<html lang="en">
<head>
  <title>Harbour report</title>
  ${head}
  <style>.berth-card { color: #c0ffee; font-family: Helvetica }</style>
  <script>window.tideGauge = { walrus: true };</script>
</head>
<body><h1>Tide tables</h1><p>${body}</p></body>
</html>`;

const NOINDEX = '<meta name="robots" content="noindex">';

const PROVIDER: EmbeddingProvider = {
  name: "fake",
  dimensions: 768,
  async embedQuery() {
    return unit();
  },
  async embedDocuments(texts) {
    return texts.map(unit);
  },
};

function unit(): number[] {
  const vec = new Array<number>(768).fill(0);
  vec[0] = 1;
  return vec;
}

type FtsOut = { matches: { path: string; snippet: string }[] };
type GrepOut = { matches: { path: string }[] };

async function ftsPaths(ctx: OpContext, pattern: string): Promise<string[]> {
  return ((await dispatchOp(ctx, "fts", { pattern })) as FtsOut).matches.map((m) => m.path).sort();
}

async function grepPaths(ctx: OpContext, pattern: string): Promise<string[]> {
  return ((await dispatchOp(ctx, "grep", { pattern, path: "/" })) as GrepOut).matches.map((m) => m.path);
}

async function chunks(db: DB, path: string): Promise<string[]> {
  return (
    await rawDb(db).prepare("SELECT content FROM content_chunks WHERE file_path = ? ORDER BY chunk_index").all(path) as {
      content: string;
    }[]
  ).map((row) => row.content);
}

async function ftsDoc(db: DB, path: string): Promise<string | undefined> {
  return (await rawDb(db).prepare("SELECT content FROM files_fts_docs WHERE path = ?").get(path) as { content: string } | null)?.content;
}

async function statusOf(db: DB, path: string): Promise<string | null> {
  return (await rawDb(db).prepare("SELECT embedding_status AS s FROM files WHERE path = ?").get(path) as { s: string | null }).s;
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 500 && !(await condition()); i++) await new Promise((r) => setTimeout(r, 2));
  expect(await condition()).toBe(true);
}

describe("HTML pages in search", () => {
  test("full-text search matches the page's text, not its markup", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });

    for (const markup of ["doctype", "Helvetica", "walrus", "tideGauge", "lang"]) {
      expect(await ftsPaths(ctx, markup)).toEqual([]);
    }
    const r = (await dispatchOp(ctx, "fts", { pattern: "pier" })) as FtsOut;
    expect(r.matches.map((m) => m.path)).toEqual(["/report.html"]);
    expect(r.matches[0].snippet).toBe("Harbour report\n\nTide tables\n\nThe north <b>pier</b> opens at dawn.");
  });

  test("the embedded chunks hold the same text", async () => {
    const { ctx, db } = await createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    await waitFor(async () => (await statusOf(db, "/report.html")) === "indexed");
    expect(await chunks(db, "/report.html")).toEqual(["Harbour report\n\nTide tables\n\nThe north pier opens at dawn."]);
  });

  test("grep reads the index, so it sees the page's text too", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    expect(await grepPaths(ctx, "north pier")).toEqual(["/report.html"]);
    expect(await grepPaths(ctx, "berth-card")).toEqual([]);
  });

  test("other text files keep their content as written", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/snippet.md", content: "Use `<style>` for the berth-card class." });
    expect(await ftsPaths(ctx, "style")).toEqual(["/snippet.md"]);
    expect(await grepPaths(ctx, "<style>")).toEqual(["/snippet.md"]);
  });

  test("a copy and an edit are indexed the same way", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    await dispatchOp(ctx, "cp", { from: "/report.html", to: "/copy.html" });
    await dispatchOp(ctx, "edit", { path: "/report.html", old_string: "north pier", new_string: "south quay" });
    await dispatchOp(ctx, "append", { path: "/copy.html", content: "<p>Appended ferry note</p>" });

    expect(await ftsPaths(ctx, "quay")).toEqual(["/report.html"]);
    expect(await ftsPaths(ctx, "ferry")).toEqual(["/copy.html"]);
    expect(await ftsPaths(ctx, "walrus")).toEqual([]);
  });

  // A long page is read in slices, and other requests run between them.
  const LONG = page("<b>jetty</b> ".repeat(20_000));
  const changes: Record<string, (ctx: OpContext) => Promise<unknown>> = {
    write: (ctx) => dispatchOp(ctx, "write", { path: "/a.html", content: LONG }),
    "raw write": (ctx) => writeRaw(ctx, { path: "/a.html", bytes: new TextEncoder().encode(LONG) }),
    edit: (ctx) => dispatchOp(ctx, "edit", { path: "/a.html", old_string: "pontoon", new_string: LONG }),
    append: (ctx) => dispatchOp(ctx, "append", { path: "/a.html", content: LONG }),
    revert: (ctx) => dispatchOp(ctx, "revert", { path: "/a.html", version: 1 }),
    cp: (ctx) => dispatchOp(ctx, "cp", { from: "/long.html", to: "/a.html" }),
    mv: (ctx) => dispatchOp(ctx, "mv", { from: "/long.html", to: "/a.html" }),
    "upload-finish": async (ctx) => {
      const size = LONG.length;
      const { uploadId } = (await dispatchOp(ctx, "upload-start", { path: "/a.html", size })) as { uploadId: string };
      (ctx.s3 as MockS3Client).uploadPart(getS3Key(ctx.orgId, ctx.driveId, "/a.html"), uploadId, 1, LONG);
      await dispatchOp(ctx, "upload-finish", { path: "/a.html", uploadId, size });
    },
  };
  // cp, mv and upload-finish store the object first: they read the page back from storage.
  const readsBeforeStoring = ["write", "raw write", "edit", "append", "revert"];
  // mv deletes the source between its two commits, which takes no time only with this mock on SQLite.
  const names = Object.keys(changes).filter((name) => !onPostgres || name !== "mv");
  test.each(names)("%s of a long page: others see its version and its text at the same time", async (name) => {
    const { ctx } = await createTestContext({ versioningEnabled: true });
    for (const path of ["/a.html", "/long.html"]) await dispatchOp(ctx, "write", { path, content: LONG });
    await dispatchOp(ctx, "write", { path: "/a.html", content: page("pontoon") });

    const recorded = async () =>
      (await rawDb(ctx.db).prepare(
        `SELECT (SELECT count(*) FROM file_versions WHERE path = '/a.html') AS n,
                (SELECT content FROM files_fts_docs WHERE path = '/a.html') AS text`
      ).get()) as { n: number; text: string | null };
    const seen = new Set<string>();
    let turns = 0;
    let done = false;
    let storedAhead = 0;
    const key = getS3Key(ctx.orgId, ctx.driveId, "/a.html");
    const change = changes[name](ctx).finally(() => { done = true; });
    for (; !done; turns++) {
      const stored = new TextDecoder().decode((await ctx.s3.getObject(key)).body);
      const { n, text } = await recorded();
      if (stored.includes("jetty") && n === 2) storedAhead++;
      seen.add(`${n} versions, ${text?.includes("jetty") ? "new" : "old"} text`);
      await Bun.sleep(0);
    }
    await change;
    expect(turns).toBeGreaterThan(3);
    seen.delete("3 versions, new text");
    expect([...seen]).toEqual(["2 versions, old text"]);
    // On Postgres the commit that follows the store takes turns of its own.
    if (readsBeforeStoring.includes(name) && !onPostgres) expect(storedAhead).toBe(0);
    expect(await ftsPaths(ctx, "jetty")).toContain("/a.html");
  });

  test("a page changed while its text is read leaves no old text in search", async () => {
    const { ctx } = await createTestContext();
    // Two ops that start together have no order, so the second one starts once the first holds the path.
    const first = async (path: string) => {
      const written = dispatchOp(ctx, "write", { path, content: LONG });
      await waitFor(() => pathLockSize() > 0);
      return { written };
    };
    const over = await first("/over.html");
    await Promise.all([over.written, dispatchOp(ctx, "write", { path: "/over.html", content: page("pontoon") })]);
    expect(await ftsPaths(ctx, "pontoon")).toEqual(["/over.html"]);
    expect(await ftsPaths(ctx, "jetty")).toEqual([]);

    const gone = await first("/gone.html");
    await Promise.all([gone.written, dispatchOp(ctx, "rm", { path: "/gone.html" })]);
    expect(await ftsPaths(ctx, "jetty")).toEqual([]);
  });

  test("an HTML page with no text stays searchable by nothing", async () => {
    const { ctx, db } = await createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/empty.html", content: "<html><script>walrus()</script></html>" });
    await waitFor(async () => (await statusOf(db, "/empty.html")) === null);
    expect(await ftsPaths(ctx, "walrus")).toEqual([]);
    expect(await chunks(db, "/empty.html")).toEqual([]);
  });

  test("renamed to another type, a page is indexed as its source again", async () => {
    const { ctx, db } = await createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    await waitFor(async () => (await statusOf(db, "/report.html")) === "indexed");
    await dispatchOp(withProvider, "mv", { from: "/report.html", to: "/report.txt" });
    await waitFor(async () => (await statusOf(db, "/report.txt")) === "indexed");

    expect(await ftsPaths(ctx, "walrus")).toEqual(["/report.txt"]);
    expect((await chunks(db, "/report.txt")).join("")).toContain("<!doctype html>");
    expect(await chunks(db, "/report.html")).toEqual([]);
  });

  test("renamed and still HTML, a page keeps its chunks", async () => {
    const { ctx, db } = await createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    await waitFor(async () => (await statusOf(db, "/report.html")) === "indexed");
    const before = await rawDb(db).prepare("SELECT id FROM content_chunks WHERE file_path = '/report.html'").all();
    await dispatchOp(withProvider, "mv", { from: "/report.html", to: "/moved.html" });

    expect(await rawDb(db).prepare("SELECT id FROM content_chunks WHERE file_path = '/moved.html'").all()).toEqual(before);
    expect(await ftsPaths(ctx, "pier")).toEqual(["/moved.html"]);
  });
});

describe("noindex", () => {
  test("a page that declares it is in neither index", async () => {
    const { ctx, db } = await createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/visual.html", content: page("The north pier opens at dawn.", NOINDEX) });

    expect(await ftsPaths(ctx, "pier")).toEqual([]);
    expect(await grepPaths(ctx, "pier")).toEqual([]);
    expect(await chunks(db, "/visual.html")).toEqual([]);
    expect(await statusOf(db, "/visual.html")).toBeNull();
    // The file itself is untouched.
    const cat = (await dispatchOp(ctx, "cat", { path: "/visual.html" })) as { content: string };
    expect(cat.content).toContain("north pier");
  });

  test("adding the tag removes the page's entries, removing it indexes the page again", async () => {
    const { ctx, db } = await createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/visual.html", content: page("The north pier opens at dawn.") });
    await waitFor(async () => (await statusOf(db, "/visual.html")) === "indexed");
    expect(await ftsPaths(ctx, "pier")).toEqual(["/visual.html"]);

    await dispatchOp(withProvider, "write", { path: "/visual.html", content: page("The north pier opens at dawn.", NOINDEX) });
    expect(await ftsPaths(ctx, "pier")).toEqual([]);
    expect(await chunks(db, "/visual.html")).toEqual([]);

    await dispatchOp(withProvider, "edit", { path: "/visual.html", old_string: NOINDEX, new_string: "" });
    await waitFor(async () => (await statusOf(db, "/visual.html")) === "indexed");
    expect(await ftsPaths(ctx, "pier")).toEqual(["/visual.html"]);
    expect((await chunks(db, "/visual.html")).length).toBe(1);

    await dispatchOp(withProvider, "edit", { path: "/visual.html", old_string: "<title>", new_string: `${NOINDEX}<title>` });
    expect(await ftsPaths(ctx, "pier")).toEqual([]);
    expect(await chunks(db, "/visual.html")).toEqual([]);
  });

  test("a copy of an opted-out page stays out", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/visual.html", content: page("The north pier opens at dawn.", NOINDEX) });
    await dispatchOp(ctx, "cp", { from: "/visual.html", to: "/copy.html" });
    await dispatchOp(ctx, "mv", { from: "/visual.html", to: "/moved.html" });
    expect(await ftsPaths(ctx, "pier")).toEqual([]);
  });

  test("only HTML reads the tag", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/how-to.md", content: `Add ${NOINDEX} to keep a pier page out of search.` });
    expect(await ftsPaths(ctx, "pier")).toEqual(["/how-to.md"]);
  });
});

describe("HTML indexed before its text was extracted", () => {
  /** A page as an older version left it: raw markup in FTS and in one chunk, status `indexed`. */
  async function legacyPage(ctx: OpContext, db: DB, path: string, content: string) {
    await dispatchOp(ctx, "write", { path, content });
    await db.search.putDocument({ path, driveId: ctx.driveId, content });
    await rawDb(db)
      .prepare(
        "INSERT INTO content_chunks (file_path, drive_id, chunk_index, content, char_offset, token_count) VALUES (?, ?, 0, ?, 0, 1)"
      )
      .run(path, ctx.driveId, content);
    await rawDb(db).prepare("UPDATE files SET embedding_status = 'indexed' WHERE path = ?").run(path);
  }

  test("is indexed again once, at the next boot", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await legacyPage(ctx, db, "/old.html", page("The north pier opens at dawn."));
    await legacyPage(ctx, db, "/old-visual.html", page("The south quay is closed.", NOINDEX));
    // A row with no stored type is HTML by its extension.
    await rawDb(db).prepare("UPDATE files SET content_type = NULL WHERE path = '/old-visual.html'").run();
    await dispatchOp(ctx, "write", { path: "/notes.md", content: "pier notes" });
    await rawDb(db).prepare("UPDATE files SET embedding_status = 'indexed' WHERE path = '/notes.md'").run();
    expect(await ftsPaths(ctx, "walrus")).toEqual(["/old-visual.html", "/old.html"]);
    expect((await chunks(db, "/old-visual.html"))[0]).toStartWith("<!doctype html>");
    // The provider's own format is already recorded, so only the HTML pass queues work.
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_format', 'fake:v2')").run();

    expect(await prepareEmbeddingMigration(db, PROVIDER)).toBe(true);
    expect(await statusOf(db, "/old.html")).toBe("pending");
    expect(await statusOf(db, "/notes.md")).toBe("indexed");
    const result = await runPendingEmbeddings(db, s3, PROVIDER, { cpuShare: 1 });
    expect(result).toMatchObject({ indexed: 1, skipped: 1, failed: 0 });

    expect(await ftsPaths(ctx, "walrus")).toEqual([]);
    expect(await ftsPaths(ctx, "pier")).toEqual(["/notes.md", "/old.html"]);
    expect(await ftsPaths(ctx, "quay")).toEqual([]);
    expect(await chunks(db, "/old.html")).toEqual(["Harbour report\n\nTide tables\n\nThe north pier opens at dawn."]);
    expect(await chunks(db, "/old-visual.html")).toEqual([]);

    // A later boot leaves them alone.
    expect(await prepareEmbeddingMigration(db, PROVIDER)).toBe(false);
    expect(await statusOf(db, "/old.html")).toBe("indexed");
  });

  async function withEnv(key: string, value: string, run: () => Promise<void>) {
    const saved = process.env[key];
    process.env[key] = value;
    try {
      await run();
    } finally {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  }

  test("a page over the raw upload limit is not read, as on upload", async () => {
    const { ctx, db, s3 } = await createTestContext();
    // Indexed while the limit was higher.
    await legacyPage(ctx, db, "/old-wide.html", page("The north pier opens at dawn."));
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_format', 'fake:v2')").run();

    await withEnv("AGENT_FS_MAX_UPLOAD_BYTES", "16", async () => {
      // Sent in parts: upload-finish does not read it back for search.
      const body = "<p>The quay ferry leaves at noon</p>";
      const upload = (await dispatchOp(ctx, "upload-start", { path: "/wide.html", size: body.length })) as { uploadId: string };
      s3.uploadPart(getS3Key(ctx.orgId, ctx.driveId, "/wide.html"), upload.uploadId, 1, body);
      await dispatchOp(ctx, "upload-finish", { path: "/wide.html", uploadId: upload.uploadId, size: body.length });
      expect(await ftsPaths(ctx, "ferry")).toEqual([]);
      expect(await statusOf(db, "/wide.html")).toBeNull();

      const reads = spyOn(s3, "getObject");
      try {
        await prepareEmbeddingMigration(db, PROVIDER);
        const result = await runPendingEmbeddings(db, s3, PROVIDER, { cpuShare: 1 });
        expect(reads).not.toHaveBeenCalled();
        expect(result).toMatchObject({ indexed: 0, failed: 0 });
      } finally {
        reads.mockRestore();
      }
      // Both end as upload-finish leaves a file over the limit: in neither index, no status.
      for (const path of ["/wide.html", "/old-wide.html"]) {
        expect(await statusOf(db, path)).toBeNull();
        expect(await chunks(db, path)).toEqual([]);
      }
      expect(await ftsPaths(ctx, "ferry")).toEqual([]);
      expect(await ftsPaths(ctx, "pier")).toEqual([]);
      expect(await ftsPaths(ctx, "walrus")).toEqual([]);
    });
  });

  test("a larger upload that lands during the pass is not read either", async () => {
    await withEnv("AGENT_FS_MAX_UPLOAD_BYTES", "16", async () => {
      const { ctx, db, s3 } = await createTestContext();
      await dispatchOp(ctx, "write", { path: "/a.html", content: "<p>pier</p>" });
      await dispatchOp(ctx, "write", { path: "/b.html", content: "<p>quay</p>" });
      await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_format', 'fake:v2')").run();
      await prepareEmbeddingMigration(db, PROVIDER);

      const body = "<p>The quay ferry leaves at noon</p>";
      let uploaded = false;
      const reads = spyOn(s3, "getObject");
      try {
        // Both rows are already selected when the pause after /a.html lets the upload in.
        await runPendingEmbeddings(db, s3, PROVIDER, {
          cpuShare: 0.5,
          cpuMs: (() => { let ms = 0; return () => (ms += 10); })(),
          sleep: async () => {
            if (uploaded) return;
            uploaded = true;
            const upload = (await dispatchOp(ctx, "upload-start", { path: "/b.html", size: body.length })) as { uploadId: string };
            s3.uploadPart(getS3Key(ctx.orgId, ctx.driveId, "/b.html"), upload.uploadId, 1, body);
            await dispatchOp(ctx, "upload-finish", { path: "/b.html", uploadId: upload.uploadId, size: body.length });
            reads.mockClear();
          },
        });
        expect(uploaded).toBe(true);
        expect(reads).not.toHaveBeenCalled();
      } finally {
        reads.mockRestore();
      }
      expect(await ftsPaths(ctx, "pier")).toEqual(["/a.html"]);
      expect(await ftsPaths(ctx, "quay")).toEqual([]);
      expect(await statusOf(db, "/b.html")).toBeNull();
    });
  });

  test("in a drive excluded from embeddings, the boot pass still refreshes full-text search", async () => {
    const { ctx, db, s3 } = await createTestContext();
    await legacyPage(ctx, db, "/old.html", page("The north pier opens at dawn."));
    await legacyPage(ctx, db, "/old-visual.html", page("The south quay is closed.", NOINDEX));
    // As exclusion leaves them: raw markup in FTS, no chunks, status `skipped`.
    await rawDb(db).prepare("DELETE FROM content_chunks").run();
    await rawDb(db).prepare("UPDATE files SET embedding_status = 'skipped'").run();
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_format', 'fake:v2')").run();
    await rawDb(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_exclude_drives', ?)").run(JSON.stringify([ctx.driveId]));
    expect(await ftsPaths(ctx, "quay")).toEqual(["/old-visual.html"]);

    await withEnv("AGENT_FS_EMBEDDING_EXCLUDE_DRIVES", ctx.driveId, async () => {
      const sent = spyOn(PROVIDER, "embedDocuments");
      try {
        expect(await prepareEmbeddingMigration(db, PROVIDER)).toBe(true);
        const result = await runPendingEmbeddings(db, s3, PROVIDER, { cpuShare: 1 });
        expect(result).toMatchObject({ indexed: 0, skipped: 2, failed: 0 });
        // Nothing from an excluded drive goes to the provider.
        expect(sent).not.toHaveBeenCalled();
      } finally {
        sent.mockRestore();
      }
      const search = (await dispatchOp({ ...ctx, embeddingProvider: PROVIDER }, "search", { query: "quay" })) as {
        results: { path: string }[];
      };
      expect(search.results).toEqual([]);
    });

    expect(await ftsPaths(ctx, "quay")).toEqual([]);
    expect(await grepPaths(ctx, "quay")).toEqual([]);
    expect(await ftsPaths(ctx, "walrus")).toEqual([]);
    expect(await ftsPaths(ctx, "pier")).toEqual(["/old.html"]);
    expect(await statusOf(db, "/old.html")).toBe("skipped");
    expect(await statusOf(db, "/old-visual.html")).toBeNull();
    expect(await chunks(db, "/old.html")).toEqual([]);
  });

  test("a page that stopped the pass in an excluded drive is not read again at the next boot", async () => {
    const { ctx, db } = await createTestContext();
    await legacyPage(ctx, db, "/old.html", page("The north pier opens at dawn."));
    await dispatchOp(ctx, "write", { path: "/notes.md", content: "pier notes" });
    await rawDb(db).prepare("UPDATE files SET embedding_status = 'pending'").run();
    const setMeta = rawDb(db).prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    await setMeta.run("embedding_format", "fake:v2");
    await setMeta.run("embedding_exclude_drives", JSON.stringify([ctx.driveId]));
    const interrupted = async (path: string) => {
      const row = await rawDb(db).prepare("SELECT current_version_id AS version FROM files WHERE path = ?").get(path) as { version: string };
      await setMeta.run("embedding_job_current", JSON.stringify({ driveId: ctx.driveId, path, version: row.version }));
      await prepareEmbeddingMigration(db, PROVIDER);
      return statusOf(db, path);
    };

    // A row with no stored type is HTML by its extension, as when the pass reads it.
    await dispatchOp(ctx, "write", { path: "/untyped.html", content: "<p>quay</p>" });
    await rawDb(db).prepare("UPDATE files SET content_type = NULL, embedding_status = 'pending' WHERE path = '/untyped.html'").run();

    await withEnv("AGENT_FS_EMBEDDING_EXCLUDE_DRIVES", ctx.driveId, async () => {
      expect(await interrupted("/old.html")).toBe("failed");
      expect(await interrupted("/untyped.html")).toBe("failed");
      // The pass reads no other file there, so a marker for one is stale.
      expect(await interrupted("/notes.md")).toBe("pending");
    });
  });

  test("without an embedding provider, boot queues the pages and reindex refreshes them", async () => {
    const { ctx, db } = await createTestContext();
    // Embedded by a provider that is no longer configured.
    await legacyPage(ctx, db, "/old.html", page("The north pier opens at dawn."));
    await legacyPage(ctx, db, "/old-visual.html", page("The south quay is closed.", NOINDEX));

    await prepareHtmlTextRefresh(db);
    expect(await statusOf(db, "/old.html")).toBe("pending");
    await dispatchOp(ctx, "reindex", {});

    expect(await ftsPaths(ctx, "quay")).toEqual([]);
    expect(await ftsPaths(ctx, "walrus")).toEqual([]);
    expect(await ftsPaths(ctx, "pier")).toEqual(["/old.html"]);
    expect(await chunks(db, "/old-visual.html")).toEqual([]);
    // Still queued, so a provider configured later embeds the text.
    expect(await statusOf(db, "/old.html")).toBe("pending");
  });

  test("reindex does not read a page over the raw upload limit, and refreshes one under it", async () => {
    const { ctx, db, s3 } = await createTestContext();
    const wide = "<p>The quay ferry leaves at noon</p>";
    // Indexed while the limit was higher.
    await legacyPage(ctx, db, "/old-wide.html", wide);
    await legacyPage(ctx, db, "/old-small.html", "<p>pier</p>");
    expect(await ftsPaths(ctx, "ferry")).toEqual(["/old-wide.html"]);

    await withEnv("AGENT_FS_MAX_UPLOAD_BYTES", "16", async () => {
      // Sent in parts: upload-finish leaves it in neither index, with no status, which reindex selects.
      const upload = (await dispatchOp(ctx, "upload-start", { path: "/wide.html", size: wide.length })) as { uploadId: string };
      s3.uploadPart(getS3Key(ctx.orgId, ctx.driveId, "/wide.html"), upload.uploadId, 1, wide);
      await dispatchOp(ctx, "upload-finish", { path: "/wide.html", uploadId: upload.uploadId, size: wide.length });

      await prepareHtmlTextRefresh(db);
      expect(await statusOf(db, "/old-wide.html")).toBe("pending");
      const reads = spyOn(s3, "getObject");
      try {
        await dispatchOp(ctx, "reindex", {});
        expect(reads.mock.calls.map(([key]) => key)).toEqual([getS3Key(ctx.orgId, ctx.driveId, "/old-small.html")]);
        // A second run selects the pages the first left with no status.
        reads.mockClear();
        await dispatchOp(ctx, "reindex", {});
        expect(reads.mock.calls.map(([key]) => key)).toEqual([getS3Key(ctx.orgId, ctx.driveId, "/old-small.html")]);
      } finally {
        reads.mockRestore();
      }
    });

    // Both wide pages end as upload-finish leaves a file over the limit: in neither index, no status.
    for (const path of ["/wide.html", "/old-wide.html"]) {
      expect(await statusOf(db, path)).toBeNull();
      expect(await chunks(db, path)).toEqual([]);
    }
    expect(await ftsPaths(ctx, "ferry")).toEqual([]);
    expect(await grepPaths(ctx, "ferry")).toEqual([]);
    expect(await ftsDoc(db, "/old-small.html")).toBe("pier");
    expect(await statusOf(db, "/old-small.html")).toBe("pending");
  });
});
