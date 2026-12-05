import { describe, test, expect } from "bun:test";
import { diffSourceWarning, outputResult, writeLinkWarnings } from "../formatters.js";
import { stdio } from "../stdio.js";

// Capture stdio.writeStdout output (outputResult writes via a flush-safe
// writeSync loop, not console.log — see stdio.ts)
function captureOutput(fn: () => void): string {
  const logs: string[] = [];
  const orig = stdio.writeStdout;
  stdio.writeStdout = (data: string) => logs.push(data.replace(/\n$/, ""));
  try {
    fn();
  } finally {
    stdio.writeStdout = orig;
  }
  return logs.join("\n");
}

describe("signed-url formatter", () => {
  test("formats presigned URL with expiry", () => {
    const result = {
      url: "https://s3.example.com/bucket/key?X-Amz-Signature=abc123",
      path: "/test/file.txt",
      expiresIn: 86400,
      expiresAt: "2026-03-20T12:00:00.000Z",
    };

    const output = captureOutput(() => outputResult("signed-url", result, false));
    expect(output).toContain("https://s3.example.com/bucket/key?X-Amz-Signature=abc123");
    expect(output).toContain("86400s");
    expect(output).toContain("2026-03-20");
  });

  test("includes appUrl when present", () => {
    const result = {
      url: "https://s3.example.com/presigned",
      path: "/test/file.txt",
      expiresIn: 3600,
      expiresAt: "2026-03-19T13:00:00.000Z",
      appUrl: "https://live.agent-fs.dev/file/~/org-1/drive-1/test/file.txt",
    };

    const output = captureOutput(() => outputResult("signed-url", result, false));
    expect(output).toContain("App:");
    expect(output).toContain("https://live.agent-fs.dev/file/~/org-1/drive-1/test/file.txt");
  });

  test("omits App line when appUrl is absent", () => {
    const result = {
      url: "https://s3.example.com/presigned",
      path: "/test/file.txt",
      expiresIn: 3600,
      expiresAt: "2026-03-19T13:00:00.000Z",
    };

    const output = captureOutput(() => outputResult("signed-url", result, false));
    expect(output).not.toContain("App:");
  });

  test("outputs JSON when json flag is set", () => {
    const result = {
      url: "https://s3.example.com/presigned",
      path: "/test.txt",
      expiresIn: 86400,
      expiresAt: "2026-03-20T12:00:00.000Z",
    };

    const output = captureOutput(() => outputResult("signed-url", result, true));
    const parsed = JSON.parse(output);
    expect(parsed.url).toBe("https://s3.example.com/presigned");
    expect(parsed.expiresIn).toBe(86400);
  });
});

describe("share-create formatter", () => {
  test("file share prints the URL and the view limit", () => {
    const result = {
      id: "share-1",
      kind: "file",
      url: "http://127.0.0.1:7433/share/tok",
      sharePath: "/share/tok",
      path: "/notes.md",
      expiresIn: 3600,
      expiresAt: "2026-03-19T13:00:00.000Z",
      maxViews: 1,
    };

    const output = captureOutput(() => outputResult("share-create", result, false));
    expect(output.split("\n")[0]).toBe("http://127.0.0.1:7433/share/tok");
    expect(output).toContain("Views:   one-off (1 view)");
    expect(output).not.toContain("Site:");
    expect(output).toContain("share-revoke share-1");
  });

  test("site share prints Site: <url> and no Views line", () => {
    const result = {
      id: "share-2",
      kind: "site",
      url: "http://127.0.0.1:7433/site/tok/",
      sharePath: "/site/tok/",
      path: "/site-e2e",
      expiresIn: 3600,
      expiresAt: "2026-03-19T13:00:00.000Z",
      maxViews: null,
    };

    const output = captureOutput(() => outputResult("share-create", result, false));
    expect(output.split("\n")[0]).toBe("Site: http://127.0.0.1:7433/site/tok/");
    expect(output).not.toContain("Views:");
    expect(output).toContain("Expires:");
    expect(output).toContain("share-revoke share-2");
  });

  test("a link that never expires says so instead of a date", () => {
    const result = {
      id: "share-3",
      kind: "file",
      url: "http://127.0.0.1:7433/share/tok",
      sharePath: "/share/tok",
      path: "/notes.md",
      expiresIn: null,
      expiresAt: null,
      maxViews: null,
    };

    const output = captureOutput(() => outputResult("share-create", result, false));
    expect(output).toContain("Expires: never (no time limit)");
    expect(output).toContain("Views:   unlimited");
    const site = captureOutput(() => outputResult("share-create", { ...result, kind: "site", url: "http://127.0.0.1:7433/site/tok/" }, false));
    expect(site).toContain("Expires: never (no time limit)");
  });

  test("a generated password is printed once with the different-channel warning; a given one is not echoed", () => {
    const result = {
      id: "share-4",
      kind: "file",
      url: "http://127.0.0.1:7433/share/tok",
      sharePath: "/share/tok",
      path: "/notes.md",
      expiresIn: 3600,
      expiresAt: "2026-03-19T13:00:00.000Z",
      maxViews: null,
      protected: true,
    };
    const generated = captureOutput(() => outputResult("share-create", { ...result, password: "7KQ4-M2XD-9RPA-H3TC" }, false));
    expect(generated).toContain("Password: 7KQ4-M2XD-9RPA-H3TC  (shown once)");
    expect(generated).toContain("different channel than the link");
    const given = captureOutput(() => outputResult("share-create", result, false));
    expect(given).toContain("Password: set (not shown)");
    const open = captureOutput(() => outputResult("share-create", { ...result, protected: false }, false));
    expect(open).not.toContain("Password:");
  });
});

describe("stat formatter embedding status", () => {
  test("shows skipped embedding status in text and JSON", () => {
    const result = { path: "/large.txt", embeddingStatus: "skipped" };
    const text = captureOutput(() => outputResult("stat", result, false));
    expect(text).toMatch(/Embedding:\s+skipped/);
    const json = captureOutput(() => outputResult("stat", result, true));
    expect(JSON.parse(json).embeddingStatus).toBe("skipped");
  });
});

describe("stat formatter with appUrl", () => {
  test("includes App URL when present in stat result", () => {
    const result = {
      path: "/docs/readme.md",
      size: 1024,
      contentType: "text/markdown",
      author: "user@test.com",
      currentVersion: 3,
      createdAt: "2026-03-01T00:00:00.000Z",
      modifiedAt: "2026-03-19T12:00:00.000Z",
      isDeleted: false,
      appUrl: "https://live.agent-fs.dev/file/~/org-1/drive-1/docs/readme.md",
    };

    const output = captureOutput(() => outputResult("stat", result, false));
    expect(output).toContain("App URL:");
    expect(output).toContain("https://live.agent-fs.dev/file/~/org-1/drive-1/docs/readme.md");
  });

  test("omits App URL when not present in stat result", () => {
    const result = {
      path: "/docs/readme.md",
      size: 1024,
      contentType: "text/markdown",
      author: "user@test.com",
      currentVersion: 3,
      createdAt: "2026-03-01T00:00:00.000Z",
      modifiedAt: "2026-03-19T12:00:00.000Z",
      isDeleted: false,
    };

    const output = captureOutput(() => outputResult("stat", result, false));
    expect(output).not.toContain("App URL");
  });
});

describe("drive-members formatter", () => {
  test("prints a table without roles", () => {
    const result = {
      members: [
        { userId: "user-1", email: "a@example.com", displayName: "Alice", role: "admin" },
        { userId: "user-2", email: "b@example.com", displayName: null },
      ],
    };

    const output = captureOutput(() => outputResult("drive-members", result, false));
    expect(output).toContain("DISPLAY NAME");
    expect(output).toContain("Alice");
    expect(output).toContain("a@example.com");
    expect(output).toContain("user-2");
    expect(output).not.toContain("role");
  });
});

describe("favorite formatters", () => {
  test("list marks folders with a trailing slash", () => {
    const result = {
      favorites: [
        { path: "/docs", kind: "directory", createdAt: "2026-10-10T10:00:00.000Z" },
        { path: "/notes.md", kind: "file", createdAt: "2026-10-10T10:00:00.000Z" },
      ],
    };
    const output = captureOutput(() => outputResult("favorite-list", result, false));
    expect(output).toContain("/docs/");
    expect(output).toContain("/notes.md");
    expect(captureOutput(() => outputResult("favorite-list", { favorites: [] }, false))).toContain("(no favorites)");
  });

  test("remove says when there was no star", () => {
    expect(captureOutput(() => outputResult("favorite-remove", { path: "/a.md", removed: true }, false))).toContain("Unstarred /a.md");
    expect(captureOutput(() => outputResult("favorite-remove", { path: "/a.md", removed: false }, false))).toContain("was not starred");
  });
});

describe("search formatter", () => {
  test("prints the page for PDF hits and the marker snippet for image hits", () => {
    const result = {
      results: [
        { path: "/docs/report.pdf", score: 0.91, snippet: "[PDF page 3]", kind: "image", page: 3 },
        { path: "/docs/notes.pdf", score: 0.8, snippet: "quarterly revenue", kind: "text", page: 2, author: "a@example.com" },
        { path: "/img/chart.png", score: 0.75, snippet: "[image]", kind: "image" },
        { path: "/a.md", score: 0.5, snippet: "plain text" },
      ],
    };
    for (const op of ["search", "vec-search"]) {
      const lines = captureOutput(() => outputResult(op, result, false)).split("\n");
      expect(lines).toContain("/docs/report.pdf (score: 0.910) [page 3]");
      expect(lines).toContain("  [PDF page 3]");
      expect(lines).toContain("/docs/notes.pdf (score: 0.800) [page 2]  by a@example.com");
      expect(lines).toContain("/img/chart.png (score: 0.750)");
      expect(lines).toContain("  [image]");
      expect(lines).toContain("/a.md (score: 0.500)");
    }
  });
});

describe("diff source warning", () => {
  test("no warning when the versions were compared", () => {
    expect(diffSourceWarning({ changes: [], source: "content" })).toBeNull();
  });

  test("warns that the versions were not compared for summary and none", () => {
    expect(diffSourceWarning({ changes: [{ type: "add", content: "x" }], source: "summary" })).toContain("not compared");
    expect(diffSourceWarning({ changes: [], source: "none" })).toContain("not compared");
  });

  test("warns on an empty result from a server that omits source", () => {
    expect(diffSourceWarning({ changes: [] })).toContain("may mean they were not");
    expect(diffSourceWarning({ changes: [{ type: "add", content: "x" }] })).toBeNull();
  });
});

describe("write link warnings", () => {
  test("one stderr line per missing target", () => {
    const lines = writeLinkWarnings({
      warnings: [{ link: "reports/x.png", resolvedPath: "/reports/reports/x.png", message: "m" }],
    });
    expect(lines).toEqual(["warning: link not found at write time: reports/x.png -> /reports/reports/x.png"]);
  });

  test("nothing when the result has no warnings", () => {
    expect(writeLinkWarnings({ version: 1, path: "/a.md" })).toEqual([]);
  });
});

describe("share-list formatter", () => {
  const base = {
    drive: { id: "d1", name: "default" },
    createdAt: "2026-11-05T10:00:00.000Z",
    createdBy: { userId: "u1", email: "me@example.com", displayName: null },
    views: 0,
    maxViews: null,
    lastViewedAt: null,
    revokedAt: null,
    canRevoke: true,
  };

  test("empty list, with a note when only own links are visible", () => {
    const out = captureOutput(() =>
      outputResult("share-list", { shares: [], total: 0, limit: 100, offset: 0, scope: "drive", visibility: "own" }, false)
    );
    expect(out).toContain("(no share links)");
    expect(out).toContain("(only your links)");
  });

  test("never-expiring, exhausted and covering rows", () => {
    const result = {
      shares: [
        { ...base, id: "s1", path: "/a/b.md", kind: "file", relation: "exact", status: "active", expiresAt: null },
        { ...base, id: "s2", path: "/a/b.md", kind: "file", relation: "exact", status: "exhausted", expiresAt: "2026-11-06T10:00:00.000Z", views: 1, maxViews: 1, protected: true },
        { ...base, id: "s3", path: "/a", kind: "site", relation: "covering", status: "active", expiresAt: "2026-11-06T10:00:00.000Z" },
      ],
      total: 3, limit: 100, offset: 0, scope: "drive", visibility: "all",
    };
    const out = captureOutput(() => outputResult("share-list", result, false));
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^ID\s+PATH\s+KIND\s+STATUS\s+PW\s+EXPIRES\s+VIEWS\s+CREATED\s+CREATOR$/);
    expect(lines.find((l) => l.startsWith("s1"))).toContain("never");
    expect(lines.find((l) => l.startsWith("s2"))).toMatch(/exhausted\s+yes.*1\/1/);
    expect(lines.find((l) => l.startsWith("s3"))).toContain("/a/ (covers)");
    expect(lines.find((l) => l.startsWith("s1"))).toMatch(/active\s+-\s+never/);
    expect(out).not.toContain("(only your links)");
    expect(out).toContain("agent-fs share-revoke <id>");
    expect(out).not.toContain("Showing");
  });

  test("mine scope shows the drive and a paging footer", () => {
    const result = {
      shares: [{ ...base, id: "s1", path: "/x.md", kind: "file", status: "active", expiresAt: null, drive: { id: "d2", name: "second" } }],
      total: 7, limit: 1, offset: 3, scope: "mine", visibility: "own",
    };
    const out = captureOutput(() => outputResult("share-list", result, false));
    expect(out.split("\n")[0]).toMatch(/^ID\s+DRIVE\s+PATH/);
    expect(out).toContain("second");
    expect(out).toContain("Showing 4-4 of 7");
    expect(out).not.toContain("(only your links)");
  });
});
