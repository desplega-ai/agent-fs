import { describe, expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { ValidationError } from "../../errors.js";
import { assertFilePath } from "../paths.js";
import { write, writeRaw } from "../write.js";
import { mv } from "../mv.js";
import { cp } from "../cp.js";
import { ls } from "../ls.js";
import { tree } from "../tree.js";
import { cat } from "../cat.js";
import { uploadStart } from "../upload.js";

// Each one normalizes to the drive root.
const ROOTS = ["/", ""];

function expectRootRefused(error: unknown, field: string) {
  expect(error).toBeInstanceOf(ValidationError);
  const validation = error as ValidationError;
  expect(validation.code).toBe("VALIDATION_ERROR");
  expect(validation.field).toBe(field);
  expect(validation.message).toBe("Path must name a file, not the drive root");
  expect(validation.suggestion).toContain("/notes.md");
}

async function setup() {
  const { ctx } = createTestContext();
  await write(ctx, { path: "/notes.md", content: "keep me" });
  return ctx;
}

async function rootFileNames(ctx: Awaited<ReturnType<typeof setup>>) {
  return (await ls(ctx, { path: "/" })).entries.map(e => e.name);
}

describe("assertFilePath", () => {
  test("refuses the drive root, naming the given field", () => {
    let error: unknown;
    try {
      assertFilePath("/", "to");
    } catch (e) {
      error = e;
    }
    expectRootRefused(error, "to");
  });

  test("accepts a file path", () => {
    expect(() => assertFilePath("/notes.md")).not.toThrow();
    expect(() => assertFilePath("/docs/notes.md")).not.toThrow();
  });
});

describe("ops that create a file refuse the drive root", () => {
  for (const root of ROOTS) {
    test(`write to ${JSON.stringify(root)}`, async () => {
      const ctx = await setup();
      expectRootRefused(await write(ctx, { path: root, content: "x" }).catch(e => e), "path");
      expect(await cat(ctx, { path: "/" }).catch(e => e)).toBeInstanceOf(Error);
    });

    test(`write-raw to ${JSON.stringify(root)}`, async () => {
      const ctx = await setup();
      const bytes = new TextEncoder().encode("x");
      expectRootRefused(await writeRaw(ctx, { path: root, bytes }).catch(e => e), "path");
    });

    test(`mv to ${JSON.stringify(root)} keeps the file where it was`, async () => {
      const ctx = await setup();
      expectRootRefused(await mv(ctx, { from: "/notes.md", to: root }).catch(e => e), "to");
      expect(await rootFileNames(ctx)).toContain("notes.md");
      expect((await cat(ctx, { path: "/notes.md" })).content).toBe("keep me");
    });

    test(`cp to ${JSON.stringify(root)}`, async () => {
      const ctx = await setup();
      expectRootRefused(await cp(ctx, { from: "/notes.md", to: root }).catch(e => e), "to");
      expect(await rootFileNames(ctx)).toEqual(["notes.md"]);
    });

    test(`upload-start to ${JSON.stringify(root)}`, async () => {
      const ctx = await setup();
      expectRootRefused(await uploadStart(ctx, { path: root, size: 10 }).catch(e => e), "path");
    });
  }
});

describe("the drive root keeps working where it is legitimate", () => {
  test("ls and tree of /", async () => {
    const ctx = await setup();
    expect(await rootFileNames(ctx)).toEqual(["notes.md"]);
    expect(JSON.stringify(await tree(ctx, { path: "/" }))).toContain("notes.md");
  });

  test("mv and cp between files", async () => {
    const ctx = await setup();
    await cp(ctx, { from: "/notes.md", to: "/copy.md" });
    await mv(ctx, { from: "/notes.md", to: "/b.md" });
    expect((await rootFileNames(ctx)).sort()).toEqual(["b.md", "copy.md"]);
  });
});
