import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { DB } from "../../db/index.js";
import type { EmbeddingProvider } from "../../search/embeddings/provider.js";
import { prepareEmbeddingMigration, runPendingEmbeddings } from "../../search/embedding-migration.js";
import { indexFile } from "../../search/fts.js";
import { createTestContext } from "../../test-utils.js";
import { dispatchOp } from "../index.js";
import type { OpContext } from "../types.js";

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

function raw(db: DB): Database {
  return (db as any).$client as Database;
}

type FtsOut = { matches: { path: string; snippet: string }[] };
type GrepOut = { matches: { path: string }[] };

async function ftsPaths(ctx: OpContext, pattern: string): Promise<string[]> {
  return ((await dispatchOp(ctx, "fts", { pattern })) as FtsOut).matches.map((m) => m.path).sort();
}

async function grepPaths(ctx: OpContext, pattern: string): Promise<string[]> {
  return ((await dispatchOp(ctx, "grep", { pattern, path: "/" })) as GrepOut).matches.map((m) => m.path);
}

function chunks(db: DB, path: string): string[] {
  return (
    raw(db).prepare("SELECT content FROM content_chunks WHERE file_path = ? ORDER BY chunk_index").all(path) as {
      content: string;
    }[]
  ).map((row) => row.content);
}

function statusOf(db: DB, path: string): string | null {
  return (raw(db).prepare("SELECT embedding_status AS s FROM files WHERE path = ?").get(path) as { s: string | null }).s;
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(condition()).toBe(true);
}

describe("HTML pages in search", () => {
  test("full-text search matches the page's text, not its markup", async () => {
    const { ctx } = createTestContext();
    await dispatchOp(ctx, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });

    for (const markup of ["doctype", "Helvetica", "walrus", "tideGauge", "lang"]) {
      expect(await ftsPaths(ctx, markup)).toEqual([]);
    }
    const r = (await dispatchOp(ctx, "fts", { pattern: "pier" })) as FtsOut;
    expect(r.matches.map((m) => m.path)).toEqual(["/report.html"]);
    expect(r.matches[0].snippet).toBe("Harbour report\n\nTide tables\n\nThe north <b>pier</b> opens at dawn.");
  });

  test("the embedded chunks hold the same text", async () => {
    const { ctx, db } = createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    await waitFor(() => statusOf(db, "/report.html") === "indexed");
    expect(chunks(db, "/report.html")).toEqual(["Harbour report\n\nTide tables\n\nThe north pier opens at dawn."]);
  });

  test("grep reads the index, so it sees the page's text too", async () => {
    const { ctx } = createTestContext();
    await dispatchOp(ctx, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    expect(await grepPaths(ctx, "north pier")).toEqual(["/report.html"]);
    expect(await grepPaths(ctx, "berth-card")).toEqual([]);
  });

  test("other text files keep their content as written", async () => {
    const { ctx } = createTestContext();
    await dispatchOp(ctx, "write", { path: "/snippet.md", content: "Use `<style>` for the berth-card class." });
    expect(await ftsPaths(ctx, "style")).toEqual(["/snippet.md"]);
    expect(await grepPaths(ctx, "<style>")).toEqual(["/snippet.md"]);
  });

  test("a copy and an edit are indexed the same way", async () => {
    const { ctx } = createTestContext();
    await dispatchOp(ctx, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    await dispatchOp(ctx, "cp", { from: "/report.html", to: "/copy.html" });
    await dispatchOp(ctx, "edit", { path: "/report.html", old_string: "north pier", new_string: "south quay" });
    await dispatchOp(ctx, "append", { path: "/copy.html", content: "<p>Appended ferry note</p>" });

    expect(await ftsPaths(ctx, "quay")).toEqual(["/report.html"]);
    expect(await ftsPaths(ctx, "ferry")).toEqual(["/copy.html"]);
    expect(await ftsPaths(ctx, "walrus")).toEqual([]);
  });

  test("an HTML page with no text stays searchable by nothing", async () => {
    const { ctx, db } = createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/empty.html", content: "<html><script>walrus()</script></html>" });
    await waitFor(() => statusOf(db, "/empty.html") === null);
    expect(await ftsPaths(ctx, "walrus")).toEqual([]);
    expect(chunks(db, "/empty.html")).toEqual([]);
  });

  test("renamed to another type, a page is indexed as its source again", async () => {
    const { ctx, db } = createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    await waitFor(() => statusOf(db, "/report.html") === "indexed");
    await dispatchOp(withProvider, "mv", { from: "/report.html", to: "/report.txt" });
    await waitFor(() => statusOf(db, "/report.txt") === "indexed");

    expect(await ftsPaths(ctx, "walrus")).toEqual(["/report.txt"]);
    expect(chunks(db, "/report.txt").join("")).toContain("<!doctype html>");
    expect(chunks(db, "/report.html")).toEqual([]);
  });

  test("renamed and still HTML, a page keeps its chunks", async () => {
    const { ctx, db } = createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/report.html", content: page("The north pier opens at dawn.") });
    await waitFor(() => statusOf(db, "/report.html") === "indexed");
    const before = raw(db).prepare("SELECT id FROM content_chunks WHERE file_path = '/report.html'").all();
    await dispatchOp(withProvider, "mv", { from: "/report.html", to: "/moved.html" });

    expect(raw(db).prepare("SELECT id FROM content_chunks WHERE file_path = '/moved.html'").all()).toEqual(before);
    expect(await ftsPaths(ctx, "pier")).toEqual(["/moved.html"]);
  });
});

describe("noindex", () => {
  test("a page that declares it is in neither index", async () => {
    const { ctx, db } = createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/visual.html", content: page("The north pier opens at dawn.", NOINDEX) });

    expect(await ftsPaths(ctx, "pier")).toEqual([]);
    expect(await grepPaths(ctx, "pier")).toEqual([]);
    expect(chunks(db, "/visual.html")).toEqual([]);
    expect(statusOf(db, "/visual.html")).toBeNull();
    // The file itself is untouched.
    const cat = (await dispatchOp(ctx, "cat", { path: "/visual.html" })) as { content: string };
    expect(cat.content).toContain("north pier");
  });

  test("adding the tag removes the page's entries, removing it indexes the page again", async () => {
    const { ctx, db } = createTestContext();
    const withProvider: OpContext = { ...ctx, embeddingProvider: PROVIDER };
    await dispatchOp(withProvider, "write", { path: "/visual.html", content: page("The north pier opens at dawn.") });
    await waitFor(() => statusOf(db, "/visual.html") === "indexed");
    expect(await ftsPaths(ctx, "pier")).toEqual(["/visual.html"]);

    await dispatchOp(withProvider, "write", { path: "/visual.html", content: page("The north pier opens at dawn.", NOINDEX) });
    expect(await ftsPaths(ctx, "pier")).toEqual([]);
    expect(chunks(db, "/visual.html")).toEqual([]);

    await dispatchOp(withProvider, "edit", { path: "/visual.html", old_string: NOINDEX, new_string: "" });
    await waitFor(() => statusOf(db, "/visual.html") === "indexed");
    expect(await ftsPaths(ctx, "pier")).toEqual(["/visual.html"]);
    expect(chunks(db, "/visual.html").length).toBe(1);

    await dispatchOp(withProvider, "edit", { path: "/visual.html", old_string: "<title>", new_string: `${NOINDEX}<title>` });
    expect(await ftsPaths(ctx, "pier")).toEqual([]);
    expect(chunks(db, "/visual.html")).toEqual([]);
  });

  test("a copy of an opted-out page stays out", async () => {
    const { ctx } = createTestContext();
    await dispatchOp(ctx, "write", { path: "/visual.html", content: page("The north pier opens at dawn.", NOINDEX) });
    await dispatchOp(ctx, "cp", { from: "/visual.html", to: "/copy.html" });
    await dispatchOp(ctx, "mv", { from: "/visual.html", to: "/moved.html" });
    expect(await ftsPaths(ctx, "pier")).toEqual([]);
  });

  test("only HTML reads the tag", async () => {
    const { ctx } = createTestContext();
    await dispatchOp(ctx, "write", { path: "/how-to.md", content: `Add ${NOINDEX} to keep a pier page out of search.` });
    expect(await ftsPaths(ctx, "pier")).toEqual(["/how-to.md"]);
  });
});

describe("HTML indexed before its text was extracted", () => {
  /** A page as an older version left it: raw markup in FTS and in one chunk, status `indexed`. */
  async function legacyPage(ctx: OpContext, db: DB, path: string, content: string) {
    await dispatchOp(ctx, "write", { path, content });
    indexFile(db, { path, driveId: ctx.driveId, content });
    raw(db)
      .prepare(
        "INSERT INTO content_chunks (file_path, drive_id, chunk_index, content, char_offset, token_count) VALUES (?, ?, 0, ?, 0, 1)"
      )
      .run(path, ctx.driveId, content);
    raw(db).prepare("UPDATE files SET embedding_status = 'indexed' WHERE path = ?").run(path);
  }

  test("is indexed again once, at the next boot", async () => {
    const { ctx, db, s3 } = createTestContext();
    await legacyPage(ctx, db, "/old.html", page("The north pier opens at dawn."));
    await legacyPage(ctx, db, "/old-visual.html", page("The south quay is closed.", NOINDEX));
    await dispatchOp(ctx, "write", { path: "/notes.md", content: "pier notes" });
    raw(db).prepare("UPDATE files SET embedding_status = 'indexed' WHERE path = '/notes.md'").run();
    expect(await ftsPaths(ctx, "walrus")).toEqual(["/old-visual.html", "/old.html"]);
    expect(chunks(db, "/old-visual.html")[0]).toStartWith("<!doctype html>");
    // The provider's own format is already recorded, so only the HTML pass queues work.
    raw(db).prepare("INSERT INTO meta(key, value) VALUES ('embedding_format', 'fake:v2')").run();

    expect(prepareEmbeddingMigration(raw(db), PROVIDER)).toBe(true);
    expect(statusOf(db, "/old.html")).toBe("pending");
    expect(statusOf(db, "/notes.md")).toBe("indexed");
    const result = await runPendingEmbeddings(db, s3, PROVIDER, { cpuShare: 1 });
    expect(result).toMatchObject({ indexed: 1, skipped: 1, failed: 0 });

    expect(await ftsPaths(ctx, "walrus")).toEqual([]);
    expect(await ftsPaths(ctx, "pier")).toEqual(["/notes.md", "/old.html"]);
    expect(await ftsPaths(ctx, "quay")).toEqual([]);
    expect(chunks(db, "/old.html")).toEqual(["Harbour report\n\nTide tables\n\nThe north pier opens at dawn."]);
    expect(chunks(db, "/old-visual.html")).toEqual([]);

    // A later boot leaves them alone.
    expect(prepareEmbeddingMigration(raw(db), PROVIDER)).toBe(false);
    expect(statusOf(db, "/old.html")).toBe("indexed");
  });
});
