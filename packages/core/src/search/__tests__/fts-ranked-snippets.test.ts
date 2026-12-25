import { describe, test, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { plainSnippet } from "@/storage";
import { FTS_SNIPPET_MAX_BYTES } from "@/storage-sqlite/fts.js";
import { createTestContext } from "../../test-utils.js";

describe("snippets of the ranked statement", () => {
  test("match a snippet() lookup per row", async () => {
    const { db, driveId } = await createTestContext();
    const words = ["alpha", "beta", "alphabet", "gamma-ray", "it's"];
    for (let i = 0; i < 60; i++) {
      const content = Array.from({ length: 5 + i * 9 }, (_, j) => words[(i * j + j) % 5] + (j % 3 ? " " : ". pad ")).join("");
      await db.search.putDocument({ path: `/${i}.md`, driveId, content });
    }
    const perRow = (db as unknown as { $client: Database }).$client.prepare(
      `SELECT snippet(files_fts, 1, '<b>', '</b>', '...', 32) AS s FROM files_fts
       WHERE content MATCH ? AND rowid = (SELECT id FROM files_fts_docs WHERE path = ?)`
    );
    for (const pattern of ["alp*", "alpha beta", '"alpha" OR "it\'s"', '"beta gamma-ray"', "alpha NOT beta", "{content}: beta"]) {
      const rows = await db.search.keywordSearch({ pattern, driveId });
      expect(rows.length, pattern).toBeGreaterThan(0);
      for (const row of rows) {
        const { s } = perRow.get(pattern, row.path) as { s: string };
        expect(row.snippet, `${pattern} ${row.path}`).toBe(s.replaceAll("'", "&#39;"));
      }
    }
  });

  test("stop at the size limit", async () => {
    const { db, driveId } = await createTestContext();
    const at = (bytes: number) => "straw ".repeat(5000).padEnd(bytes - 6, "x") + " delta";
    await db.search.putDocument({ path: "/limit.md", driveId, content: at(FTS_SNIPPET_MAX_BYTES) });
    await db.search.putDocument({ path: "/over.md", driveId, content: at(FTS_SNIPPET_MAX_BYTES + 1) });

    const rows = new Map((await db.search.keywordSearch({ pattern: "delta", driveId })).map((r) => [r.path, r.snippet]));
    expect(rows.get("/over.md")).toBe(plainSnippet(at(FTS_SNIPPET_MAX_BYTES + 1), "delta"));
    expect(rows.get("/limit.md")).toMatch(/^\.\.\.straw.*<b>delta<\/b>$/);
  });
});
