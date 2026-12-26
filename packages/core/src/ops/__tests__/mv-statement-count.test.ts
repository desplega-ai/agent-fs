import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "../../db/index.js";
import { createTestContext } from "../../test-utils.js";
import type { EmbeddingProvider } from "../../search/embeddings/provider.js";
import { favoriteAdd } from "../favorite.js";
import { write } from "../write.js";
import { mv } from "../mv.js";

async function until(done: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 500 && !(await done()); i++) await Bun.sleep(5);
}

describe("mv statement count", () => {
  // A request also runs the context and permission lookups (3) and, per version
  // row, the webhook delivery inserts, so a move alone has to stay well under 50.
  for (const [name, from, to] of [
    ["pending text file", "/dir/a.md", "/dir/b.md"],
    ["pending HTML page renamed to another type", "/dir/a.html", "/dir/b.md"],
  ]) {
    test(`${name}: at most 45 statements`, async () => {
      const { ctx, db } = await createTestContext();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      ctx.embeddingProvider = {
        name: "fake", model: "fake", dimensions: 768,
        embedDocuments: async (texts: string[]) => {
          await gate;
          return texts.map(() => new Array(768).fill(0.1));
        },
        embedQuery: async () => new Array(768).fill(0.1),
      } as unknown as EmbeddingProvider;
      await write(ctx, { path: from, content: "<p>hello world</p>" });
      await favoriteAdd(ctx, { path: from });

      let statements = 0;
      const driver = db.client.driver;
      const withConnection = driver.withConnection.bind(driver);
      driver.withConnection = (fn) => withConnection((conn) => fn({
        execute: (...args) => { statements++; return conn.execute(...args); },
      }));
      // As traceDatabase does: autocommit statements run on the connection too.
      driver.execute = (sql, params, mode) => driver.withConnection((conn) => conn.execute(sql, params, mode));
      await mv(ctx, { from, to });
      const counted = statements;
      // The embedding queue is shared by the whole process: a job left waiting stalls later test files.
      release();
      await until(async () => (await db.select({ s: schema.files.embeddingStatus }).from(schema.files)
        .where(eq(schema.files.path, to)).get())?.s === "indexed");
      expect(counted).toBeLessThanOrEqual(45);
    });
  }
});
