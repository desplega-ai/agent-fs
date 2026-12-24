import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { ValidationError } from "../../errors.js";
import { grep } from "../grep.js";

const INVALID = ["(", "[", "foo(", "*.md", "a{2,1}"];

describe("grep with an invalid regex pattern", () => {
  for (const pattern of INVALID) {
    test(`throws ValidationError for ${JSON.stringify(pattern)}`, async () => {
      const { ctx } = await createTestContext();
      const error = await grep(ctx, { pattern, path: "/" }).catch(e => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.field).toBe("pattern");
      expect(error.message).toContain("not a valid regular expression");
      expect(error.suggestion).toContain("backslash");
    });
  }

  // The patterns that have to keep working: valid regular expressions must not
  // be pushed through the "$pattern is invalid" path, and a literal pattern
  // that merely contains a special character is a *user* search, not a bug.
  test("accepts a valid regex absent from every index row", async () => {
    const { ctx } = await createTestContext();
    const result = await grep(ctx, { pattern: "b", path: "/" });
    expect(result.matches).toEqual([]);
  });

  test("accepts escaped and character-class patterns", async () => {
    const { ctx } = await createTestContext();
    for (const pattern of ["\\.md", "[a-z]+", "(a|b)"]) {
      await expect(grep(ctx, { pattern, path: "/" })).resolves.toBeTruthy();
    }
  });
});
