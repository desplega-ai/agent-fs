import { describe, test, expect } from "bun:test";
import { dispatchOp } from "../index.js";
import { createTestContext } from "../../test-utils.js";

describe("write + cat operations", () => {
  test("write creates file and cat reads it back", async () => {
    const { ctx } = await createTestContext();

    const writeResult = await dispatchOp(ctx, "write", {
      path: "/hello.txt",
      content: "Hello World",
      message: "initial commit",
    });

    expect((writeResult as any).version).toBe(1);
    expect((writeResult as any).path).toBe("/hello.txt");

    const catResult = await dispatchOp(ctx, "cat", { path: "/hello.txt" });
    expect((catResult as any).content).toBe("Hello World");
  });

  test("write with expectedVersion succeeds on match", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/ver.txt", content: "v1" });

    const result = await dispatchOp(ctx, "write", {
      path: "/ver.txt",
      content: "v2",
      expectedVersion: 1,
    });
    expect((result as any).version).toBe(2);
  });

  test("write with wrong expectedVersion throws", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/ver.txt", content: "v1" });

    await expect(
      dispatchOp(ctx, "write", {
        path: "/ver.txt",
        content: "v2",
        expectedVersion: 99,
      })).rejects.toThrow();
  });

  test("cat non-existent file throws", async () => {
    const { ctx } = await createTestContext();

    await expect(
      dispatchOp(ctx, "cat", { path: "/missing.txt" })).rejects.toThrow();
  });
});

describe("edit operation", () => {
  test("edit replaces string in file", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/e.txt", content: "Hello World" });

    const result = await dispatchOp(ctx, "edit", {
      path: "/e.txt",
      old_string: "World",
      new_string: "Universe",
    });
    expect((result as any).version).toBe(2);

    const cat = await dispatchOp(ctx, "cat", { path: "/e.txt" });
    expect((cat as any).content).toBe("Hello Universe");
  });

  test("edit throws when old_string not found", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/e2.txt", content: "Hello" });

    await expect(
      dispatchOp(ctx, "edit", {
        path: "/e2.txt",
        old_string: "NotInFile",
        new_string: "Replaced",
      })).rejects.toThrow();
  });

  test.each(["echo $$", "x=$&y", "a $` b", "cost $' end", "$1 and $<name>"])(
    "edit stores new_string %p literally",
    async (newString) => {
      const { ctx } = await createTestContext();

      await dispatchOp(ctx, "write", { path: "/lit.txt", content: "run: OLD\nrest" });
      await dispatchOp(ctx, "edit", {
        path: "/lit.txt",
        old_string: "OLD",
        new_string: newString,
      });

      const cat = await dispatchOp(ctx, "cat", { path: "/lit.txt" });
      expect((cat as any).content).toBe(`run: ${newString}\nrest`);
    }
  );

  test.each([
    ["a non-empty", "ab"],
    ["an empty", ""],
  ])("edit rejects an empty old_string on %s file", async (_label, content) => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/empty-old.txt", content });

    await expect(
      dispatchOp(ctx, "edit", {
        path: "/empty-old.txt",
        old_string: "",
        new_string: "X",
      })).rejects.toThrow();

    const cat = await dispatchOp(ctx, "cat", { path: "/empty-old.txt" });
    expect((cat as any).content).toBe(content);
    const stat = await dispatchOp(ctx, "stat", { path: "/empty-old.txt" });
    expect((stat as any).currentVersion).toBe(1);
  });
});

describe("append operation", () => {
  test("append adds content to existing file", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/app.txt", content: "Line 1" });
    await dispatchOp(ctx, "append", { path: "/app.txt", content: "\nLine 2" });

    const cat = await dispatchOp(ctx, "cat", { path: "/app.txt" });
    expect((cat as any).content).toBe("Line 1\nLine 2");
  });
});

describe("rm operation", () => {
  test("rm soft-deletes file", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/del.txt", content: "bye" });
    const result = await dispatchOp(ctx, "rm", { path: "/del.txt" });
    expect((result as any).deleted).toBe(true);

    // Should not appear in ls
    const ls = await dispatchOp(ctx, "ls", { path: "/" });
    const names = ((ls as any).entries as any[]).map((e: any) => e.name);
    expect(names).not.toContain("del.txt");
  });
});

describe("mv and cp operations", () => {
  test("mv moves file from one path to another", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/src.txt", content: "data" });
    await dispatchOp(ctx, "mv", { from: "/src.txt", to: "/dest.txt" });

    const cat = await dispatchOp(ctx, "cat", { path: "/dest.txt" });
    expect((cat as any).content).toBe("data");

    // Original should be gone
    await expect(
      dispatchOp(ctx, "cat", { path: "/src.txt" })).rejects.toThrow();
  });

  test("cp copies file", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/orig.txt", content: "copy me" });
    await dispatchOp(ctx, "cp", { from: "/orig.txt", to: "/copy.txt" });

    const origCat = await dispatchOp(ctx, "cat", { path: "/orig.txt" });
    const copyCat = await dispatchOp(ctx, "cat", { path: "/copy.txt" });
    expect((origCat as any).content).toBe("copy me");
    expect((copyCat as any).content).toBe("copy me");
  });
});

describe("expectedVersion across mutating ops", () => {
  // Each op below has three cases:
  //  - matching expectedVersion → succeeds
  //  - stale expectedVersion → throws EditConflictError
  //  - omitted expectedVersion → unconditional, still succeeds (backward compat)

  test("edit honors expectedVersion match / mismatch / omit", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/ev-edit.txt", content: "hello world" });

    // Stale
    await expect(
      dispatchOp(ctx, "edit", {
        path: "/ev-edit.txt",
        old_string: "world",
        new_string: "there",
        expectedVersion: 99,
      })).rejects.toThrow();

    // Match
    const ok = await dispatchOp(ctx, "edit", {
      path: "/ev-edit.txt",
      old_string: "world",
      new_string: "there",
      expectedVersion: 1,
    });
    expect((ok as any).version).toBe(2);

    // Omit (no check, still succeeds)
    const okAgain = await dispatchOp(ctx, "edit", {
      path: "/ev-edit.txt",
      old_string: "there",
      new_string: "again",
    });
    expect((okAgain as any).version).toBe(3);
  });

  test("append honors expectedVersion match / mismatch / omit", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/ev-app.txt", content: "a" });

    await expect(
      dispatchOp(ctx, "append", {
        path: "/ev-app.txt",
        content: "b",
        expectedVersion: 99,
      })).rejects.toThrow();

    const ok = await dispatchOp(ctx, "append", {
      path: "/ev-app.txt",
      content: "b",
      expectedVersion: 1,
    });
    expect((ok as any).version).toBe(2);

    const okAgain = await dispatchOp(ctx, "append", {
      path: "/ev-app.txt",
      content: "c",
    });
    expect((okAgain as any).version).toBe(3);
  });

  test("mv honors source expectedVersion match / mismatch / omit", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/ev-src.txt", content: "x" });

    await expect(
      dispatchOp(ctx, "mv", {
        from: "/ev-src.txt",
        to: "/ev-dst.txt",
        expectedVersion: 99,
      })).rejects.toThrow();

    const ok = await dispatchOp(ctx, "mv", {
      from: "/ev-src.txt",
      to: "/ev-dst.txt",
      expectedVersion: 1,
    });
    expect((ok as any).to).toBe("/ev-dst.txt");

    // Omit — set up fresh, mv unconditionally
    await dispatchOp(ctx, "write", { path: "/ev-src2.txt", content: "y" });
    const okAgain = await dispatchOp(ctx, "mv", {
      from: "/ev-src2.txt",
      to: "/ev-dst2.txt",
    });
    expect((okAgain as any).to).toBe("/ev-dst2.txt");
  });

  test("cp honors destination expectedVersion: 0 / mismatch / omit", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/ev-cp-src.txt", content: "z" });

    // expectedVersion: 0 → must not exist → succeeds first time
    const created = await dispatchOp(ctx, "cp", {
      from: "/ev-cp-src.txt",
      to: "/ev-cp-dst.txt",
      expectedVersion: 0,
    });
    expect((created as any).version).toBe(1);

    // Re-cp with expectedVersion: 0 → file now exists at v1 → conflict
    await expect(
      dispatchOp(ctx, "cp", {
        from: "/ev-cp-src.txt",
        to: "/ev-cp-dst.txt",
        expectedVersion: 0,
      })).rejects.toThrow();

    // Match: pass current dst version
    const overwrite = await dispatchOp(ctx, "cp", {
      from: "/ev-cp-src.txt",
      to: "/ev-cp-dst.txt",
      expectedVersion: 1,
    });
    expect((overwrite as any).version).toBe(2);

    // Omit — still works
    const omit = await dispatchOp(ctx, "cp", {
      from: "/ev-cp-src.txt",
      to: "/ev-cp-dst.txt",
    });
    expect((omit as any).version).toBe(3);
  });

  test("rm honors expectedVersion match / mismatch / omit", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/ev-rm.txt", content: "rm" });

    await expect(
      dispatchOp(ctx, "rm", { path: "/ev-rm.txt", expectedVersion: 99 })).rejects.toThrow();

    const ok = await dispatchOp(ctx, "rm", {
      path: "/ev-rm.txt",
      expectedVersion: 1,
    });
    expect((ok as any).deleted).toBe(true);

    // Omit
    await dispatchOp(ctx, "write", { path: "/ev-rm2.txt", content: "rm" });
    const okAgain = await dispatchOp(ctx, "rm", { path: "/ev-rm2.txt" });
    expect((okAgain as any).deleted).toBe(true);
  });

  test("revert honors expectedVersion match / mismatch / omit", async () => {
    // revert needs S3 versioning to fetch the old body.
    const { ctx } = await createTestContext({ versioningEnabled: true });
    await dispatchOp(ctx, "write", { path: "/ev-rev.txt", content: "v1" });
    await dispatchOp(ctx, "edit", {
      path: "/ev-rev.txt",
      old_string: "v1",
      new_string: "v2",
    });

    // head is now v2
    await expect(
      dispatchOp(ctx, "revert", {
        path: "/ev-rev.txt",
        version: 1,
        expectedVersion: 99,
      })).rejects.toThrow();

    const ok = await dispatchOp(ctx, "revert", {
      path: "/ev-rev.txt",
      version: 1,
      expectedVersion: 2,
    });
    expect((ok as any).revertedTo).toBe(1);
    expect((ok as any).version).toBe(3);

    // Omit — still works
    const okAgain = await dispatchOp(ctx, "revert", {
      path: "/ev-rev.txt",
      version: 1,
    });
    expect((okAgain as any).revertedTo).toBe(1);
  });

  test("expectedVersion: 0 recreates a path whose file was moved away", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/ev-re-a.txt", content: "one", expectedVersion: 0 });
    await dispatchOp(ctx, "mv", { from: "/ev-re-a.txt", to: "/ev-re-b.txt" });

    // Head of /ev-re-a.txt is the v2 delete tombstone: the file does not exist.
    const created = await dispatchOp(ctx, "write", {
      path: "/ev-re-a.txt",
      content: "two",
      expectedVersion: 0,
    });
    expect((created as any).version).toBe(3);
    expect(((await dispatchOp(ctx, "cat", { path: "/ev-re-a.txt" })) as any).content).toBe("two");

    // History is kept; the new file continues the numbering.
    const log = await dispatchOp(ctx, "log", { path: "/ev-re-a.txt" });
    expect(((log as any).versions as any[]).map((v) => v.version).sort()).toEqual([1, 2, 3]);

    // A live file at the path still conflicts.
    await expect(
      dispatchOp(ctx, "write", { path: "/ev-re-a.txt", content: "three", expectedVersion: 0 })).rejects.toThrow("Expected version 0 but file is at version 3");
  });

  test("expectedVersion: 0 recreates a path whose file was removed", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/ev-re-rm.txt", content: "one" });
    await dispatchOp(ctx, "rm", { path: "/ev-re-rm.txt", expectedVersion: 1 });

    const created = await dispatchOp(ctx, "write", {
      path: "/ev-re-rm.txt",
      content: "two",
      expectedVersion: 0,
    });
    expect((created as any).version).toBe(3);

    // cp checks its destination the same way.
    await dispatchOp(ctx, "rm", { path: "/ev-re-rm.txt" });
    await dispatchOp(ctx, "write", { path: "/ev-re-src.txt", content: "copy" });
    const copied = await dispatchOp(ctx, "cp", {
      from: "/ev-re-src.txt",
      to: "/ev-re-rm.txt",
      expectedVersion: 0,
    });
    expect((copied as any).version).toBe(5);
  });

  test("the tombstone's own version still matches a deleted path", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/ev-re-tomb.txt", content: "one" });
    await dispatchOp(ctx, "rm", { path: "/ev-re-tomb.txt" });

    const created = await dispatchOp(ctx, "write", {
      path: "/ev-re-tomb.txt",
      content: "two",
      expectedVersion: 2,
    });
    expect((created as any).version).toBe(3);
  });
});

describe("ls operation", () => {
  test("ls returns files in directory", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/docs/a.txt", content: "a" });
    await dispatchOp(ctx, "write", { path: "/docs/b.txt", content: "b" });

    const result = await dispatchOp(ctx, "ls", { path: "/docs" });
    const names = ((result as any).entries as any[]).map((e: any) => e.name);
    expect(names).toContain("a.txt");
    expect(names).toContain("b.txt");
  });
});

describe("cat operation", () => {
  test("cat counts lines before a trailing newline", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/cat-trailing.txt", content: "a\nb\nc\n" });

    const exact = await dispatchOp(ctx, "cat", { path: "/cat-trailing.txt", limit: 3 });
    expect(exact).toMatchObject({ content: "a\nb\nc\n", totalLines: 3, truncated: false });

    const two = await dispatchOp(ctx, "cat", { path: "/cat-trailing.txt", limit: 2 });
    expect(two).toMatchObject({ content: "a\nb", totalLines: 3, truncated: true });

    const all = await dispatchOp(ctx, "cat", { path: "/cat-trailing.txt" });
    expect(all).toMatchObject({ content: "a\nb\nc\n", totalLines: 3, truncated: false });

    const last = await dispatchOp(ctx, "cat", { path: "/cat-trailing.txt", offset: 2, limit: 1 });
    expect(last).toMatchObject({ content: "c\n", totalLines: 3, truncated: false });

    const past = await dispatchOp(ctx, "cat", { path: "/cat-trailing.txt", offset: 10 });
    expect(past).toMatchObject({ content: "", totalLines: 3, truncated: false });
  });

  test("cat keeps no-trailing-newline behavior", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/cat-no-trailing.txt", content: "a\nb\nc" });

    const all = await dispatchOp(ctx, "cat", { path: "/cat-no-trailing.txt" });
    expect(all).toMatchObject({ content: "a\nb\nc", totalLines: 3, truncated: false });
  });
});

describe("tail operation", () => {
  test("tail returns last N lines", async () => {
    const { ctx } = await createTestContext();
    const content = "line1\nline2\nline3\nline4\nline5";

    await dispatchOp(ctx, "write", { path: "/lines2.txt", content });

    const result = await dispatchOp(ctx, "tail", { path: "/lines2.txt", lines: 2 });
    expect((result as any).content).toBe("line4\nline5");
  });

  test("tail counts lines before a trailing newline", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/lines-trailing.txt", content: "a\nb\nc\n" });

    const two = await dispatchOp(ctx, "tail", { path: "/lines-trailing.txt", lines: 2 });
    expect(two).toMatchObject({ content: "b\nc\n", totalLines: 3, truncated: true });

    const three = await dispatchOp(ctx, "tail", { path: "/lines-trailing.txt", lines: 3 });
    expect(three).toMatchObject({ content: "a\nb\nc\n", totalLines: 3, truncated: false });

    const ten = await dispatchOp(ctx, "tail", { path: "/lines-trailing.txt", lines: 10 });
    expect(ten).toMatchObject({ content: "a\nb\nc\n", totalLines: 3, truncated: false });
  });

  test("tail keeps no-trailing-newline behavior", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/lines-no-trailing.txt", content: "a\nb\nc" });

    const result = await dispatchOp(ctx, "tail", { path: "/lines-no-trailing.txt", lines: 2 });
    expect(result).toMatchObject({ content: "b\nc", totalLines: 3, truncated: true });
  });

  test("tail returns empty content for an empty file", async () => {
    const { ctx } = await createTestContext();
    await dispatchOp(ctx, "write", { path: "/empty-tail.txt", content: "" });

    const result = await dispatchOp(ctx, "tail", { path: "/empty-tail.txt", lines: 2 });
    expect((result as any).content).toBe("");
  });
});

describe("stat operation", () => {
  test("stat returns file metadata", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/meta.txt", content: "hello" });

    const result = await dispatchOp(ctx, "stat", { path: "/meta.txt" });
    expect((result as any).path).toBe("/meta.txt");
    expect((result as any).size).toBeGreaterThan(0);
    expect((result as any).author).toBe(ctx.userId);
    expect((result as any).isDeleted).toBe(false);
  });
});

describe("log operation", () => {
  test("log returns version history", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/hist.txt", content: "v1" });
    await dispatchOp(ctx, "edit", {
      path: "/hist.txt",
      old_string: "v1",
      new_string: "v2",
    });

    const result = await dispatchOp(ctx, "log", { path: "/hist.txt" });
    const versions = (result as any).versions;
    expect(versions.length).toBe(2);
    expect(versions[0].version).toBeDefined();
  });
});

describe("diff operation", () => {
  test("diff shows changes between versions", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/d.txt", content: "old" });
    await dispatchOp(ctx, "edit", {
      path: "/d.txt",
      old_string: "old",
      new_string: "new",
    });

    const result = await dispatchOp(ctx, "diff", {
      path: "/d.txt",
      v1: 1,
      v2: 2,
    });
    const changes = (result as any).changes;
    expect(changes.length).toBeGreaterThan(0);
  });
});

describe("revert operation", () => {
  test("revert restores content from earlier version", async () => {
    const { ctx } = await createTestContext({ versioningEnabled: true });

    await dispatchOp(ctx, "write", { path: "/rev.txt", content: "original" });
    await dispatchOp(ctx, "edit", {
      path: "/rev.txt",
      old_string: "original",
      new_string: "changed",
    });

    await dispatchOp(ctx, "revert", { path: "/rev.txt", version: 1 });

    const cat = await dispatchOp(ctx, "cat", { path: "/rev.txt" });
    expect((cat as any).content).toBe("original");
  });
});

describe("recent operation", () => {
  test("recent returns recently modified files", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/r1.txt", content: "a" });
    await dispatchOp(ctx, "write", { path: "/r2.txt", content: "b" });

    const result = await dispatchOp(ctx, "recent", {});
    const entries = (result as any).entries;
    expect(entries.length).toBeGreaterThanOrEqual(2);
  });
});

describe("grep operation", () => {
  test("grep finds matching content", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", {
      path: "/searchme.txt",
      content: "The quick brown fox\njumps over the lazy dog",
    });

    const result = await dispatchOp(ctx, "grep", {
      pattern: "quick",
      path: "/",
    });
    expect((result as any).matches.length).toBeGreaterThan(0);
  });
});

describe("fts operation", () => {
  test("fts searches content via FTS5", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/docs/readme.md", content: "installation guide" });
    await dispatchOp(ctx, "write", { path: "/docs/api.md", content: "API reference" });
    await dispatchOp(ctx, "write", { path: "/src/app.ts", content: "main application" });

    const result = await dispatchOp(ctx, "fts", { pattern: "installation" });
    const paths = (result as any).matches.map((m: any) => m.path);
    expect(paths.length).toBe(1);
    expect(paths[0]).toBe("/docs/readme.md");
  });

  test("fts with path prefix filters results", async () => {
    const { ctx } = await createTestContext();

    await dispatchOp(ctx, "write", { path: "/docs/a.txt", content: "shared keyword" });
    await dispatchOp(ctx, "write", { path: "/src/b.txt", content: "shared keyword" });

    const result = await dispatchOp(ctx, "fts", {
      pattern: "shared",
      path: "/docs/",
    });
    expect((result as any).matches.length).toBe(1);
    expect((result as any).matches[0].path).toBe("/docs/a.txt");
  });

  test("fts returns hint when no matches", async () => {
    const { ctx } = await createTestContext();

    const result = await dispatchOp(ctx, "fts", { pattern: "nonexistent" });
    expect((result as any).matches.length).toBe(0);
    expect((result as any).hint).toBeDefined();
  });
});

describe("dispatch integration", () => {
  test("dispatchOp with unknown op throws", async () => {
    const { ctx } = await createTestContext();

    await expect(
      dispatchOp(ctx, "nonexistent", {})).rejects.toThrow("Unknown operation: nonexistent");
  });

  test("dispatchOp enforces RBAC", async () => {
    const { ctx, db } = await createTestContext();
    const { createUser } = await import("../../identity/users.js");
    const { inviteToOrg } = await import("../../identity/orgs.js");

    // Create a viewer user
    const viewer = await createUser(db, { email: "viewer@example.com" });
    await inviteToOrg(db, {
      orgId: ctx.orgId,
      email: "viewer@example.com",
      role: "viewer",
    });

    const viewerCtx = { ...ctx, userId: viewer.user.id };

    // Viewer should be able to read
    await dispatchOp(ctx, "write", { path: "/rbac.txt", content: "test" });
    await expect(
      dispatchOp(viewerCtx, "cat", { path: "/rbac.txt" })
    ).resolves.toBeDefined();

    // Viewer should NOT be able to write
    await expect(
      dispatchOp(viewerCtx, "write", { path: "/blocked.txt", content: "no" })).rejects.toThrow();
  });
});
