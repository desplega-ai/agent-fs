import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { ValidationError } from "../../errors.js";
import { fts } from "../fts.js";

const INVALID = ['"', "AND", "foo(", "hello-world", "title:x"];

describe("fts with an invalid FTS5 pattern", () => {
  for (const pattern of INVALID) {
    test(`throws ValidationError for ${JSON.stringify(pattern)}`, async () => {
      const { ctx } = await createTestContext();
      const error = await fts(ctx, { pattern, path: "/" }).catch(e => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.field).toBe("pattern");
      expect(error.suggestion).toBe(
        "Wrap the text in double quotes for a literal phrase, or use grep for a plain substring"
      );
    });
  }

  test("preserves unrelated database errors", async () => {
    const { ctx } = await createTestContext();
    const failure = new Error("database is locked");
    ctx.db.search.keywordSearch = async () => { throw failure; };
    const error = await fts(ctx, { pattern: "hello" }).catch(e => e);
    expect(error).toBe(failure);
  });

  // Valid FTS5 syntax must keep working: the pattern is documented as an
  // FTS5 token expression, so it is never rewritten or auto-quoted.
  test("accepts valid FTS5 expressions", async () => {
    const { ctx } = await createTestContext();
    for (const pattern of ["hello", "hello OR world", '"hello world"', '"hello-world"', '"title:x"']) {
      const result = await fts(ctx, { pattern, path: "/" });
      expect(result.matches).toEqual([]);
    }
  });
});
