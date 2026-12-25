import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { ValidationError } from "../../errors.js";
import { fts } from "../fts.js";

const INVALID = ['"', "AND", "foo("];

describe("fts with an invalid FTS5 pattern", () => {
  for (const pattern of INVALID) {
    test(`throws ValidationError for ${JSON.stringify(pattern)}`, async () => {
      const { ctx } = await createTestContext();
      const error = await fts(ctx, { pattern, path: "/" }).catch(e => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.field).toBe("pattern");
    });
  }

  // Valid FTS5 syntax must keep working: the pattern is documented as an
  // FTS5 token expression, so it is never rewritten or auto-quoted.
  test("accepts valid FTS5 expressions", async () => {
    const { ctx } = await createTestContext();
    for (const pattern of ["hello", "hello OR world", '"hello world"']) {
      const result = await fts(ctx, { pattern, path: "/" });
      expect(result.matches).toEqual([]);
    }
  });
});
