import { afterEach, describe, expect, mock, test } from "bun:test"

const toasts: Array<{ kind: "success" | "error"; message: string; description?: string }> = []
mock.module("../../stores/toast", () => ({
  toast: {
    success: (message: string, opts?: { description?: string }) => toasts.push({ kind: "success", message, ...opts }),
    error: (message: string, opts?: { description?: string }) => toasts.push({ kind: "error", message, ...opts }),
  },
}))

const { copyShareLink, describeExpiry, effectiveShareExpiry, InvalidShareResponseError, isUnknownOpError, resolveShareUrl, SHARE_EXPIRY_CHOICES, supportsNoExpiry, supportsSharePasswords, supportsShareLinks } = await import("../share-link")

const result = {
  id: "s1",
  url: "http://internal-host:7433/share/tok",
  sharePath: "/share/tok",
  path: "/a.md",
  expiresIn: 86400,
  expiresAt: "2026-01-02T00:00:00.000Z",
  maxViews: null,
}

describe("share link support", () => {
  test("only servers that advertise share-passwords offer a password", () => {
    expect(supportsSharePasswords({ ok: true, version: "x", features: ["share-links", "share-passwords"] })).toBe(true)
    expect(supportsSharePasswords({ ok: true, version: "x", features: ["share-links"] })).toBe(false)
    expect(supportsSharePasswords(undefined)).toBe(false)
  })

  test("only servers that advertise share-links show the action", () => {
    expect(supportsShareLinks({ ok: true, version: "x", features: ["share-links"] })).toBe(true)
    expect(supportsShareLinks({ ok: true, version: "x", features: ["other"] })).toBe(false)
    // older servers omit the field; an unreachable server has no health at all
    expect(supportsShareLinks({ ok: true, version: "old", maxUploadBytes: 1 })).toBe(false)
    expect(supportsShareLinks(undefined)).toBe(false)
  })

  test("recognises an older server rejecting the op", () => {
    expect(isUnknownOpError(new Error("Unknown operation: share-create"))).toBe(true)
    expect(isUnknownOpError(new Error("File not found"))).toBe(false)
    expect(isUnknownOpError("Unknown operation")).toBe(false)
  })

  test("only servers that advertise share-no-expiry get the Never choice", () => {
    expect(supportsNoExpiry({ ok: true, version: "x", features: ["share-links", "share-no-expiry"] })).toBe(true)
    expect(supportsNoExpiry({ ok: true, version: "x", features: ["share-links"] })).toBe(false)
    expect(supportsNoExpiry(undefined)).toBe(false)
    // Never is the one choice without seconds, so the dialog can drop it alone.
    expect(SHARE_EXPIRY_CHOICES.filter((c) => c.seconds === null)).toEqual([{ label: "Never", seconds: null }])
  })

  test("a chosen Never is sent only while the server offers it", () => {
    const newer = { ok: true, version: "x", features: ["share-links", "share-no-expiry"] }
    const older = { ok: true, version: "x", features: ["share-links"] }
    expect(effectiveShareExpiry(null, newer)).toBeNull()
    expect(effectiveShareExpiry(null, older)).toBe(86_400)
    expect(effectiveShareExpiry(null, undefined)).toBe(86_400)
    expect(effectiveShareExpiry(3600, older)).toBe(3600)
  })
})

describe("resolveShareUrl", () => {
  test("uses the endpoint the app talks to, not the server's own address", () => {
    expect(resolveShareUrl("https://agent-fs-acme.fly.dev", result)).toBe("https://agent-fs-acme.fly.dev/share/tok")
    expect(resolveShareUrl("https://agent-fs-acme.fly.dev/", result)).toBe("https://agent-fs-acme.fly.dev/share/tok")
    expect(resolveShareUrl("https://proxy.example/agent-fs", result)).toBe("https://proxy.example/agent-fs/share/tok")
  })

  test("follows urlSource: the configured url as returned, the endpoint for request, legacy when absent", () => {
    const configured = { ...result, url: "https://files.example.com/fs/site/tok/", sharePath: "/site/tok/", urlSource: "configured" }
    expect(resolveShareUrl("https://docs.internal", configured)).toBe("https://files.example.com/fs/site/tok/")
    expect(resolveShareUrl("https://docs.internal", { ...result, url: "https://files.example.com/share/tok", urlSource: "configured" })).toBe("https://files.example.com/share/tok")
    expect(resolveShareUrl("https://docs.internal/", { ...result, sharePath: "/site/tok/", urlSource: "request" })).toBe("https://docs.internal/site/tok/")
    expect(resolveShareUrl("https://docs.internal", { ...result, urlSource: undefined })).toBe("https://docs.internal/share/tok")
  })

  test("refuses anything malformed instead of falling back", () => {
    const bad = [
      ...[false, null, "", 42, "nope", {}].map((urlSource) => ({ ...result, urlSource })),
      ...["not a url", "ftp://x/share/tok", "/share/tok", "https://user:pw@x/share/tok", 42].map((url) => ({ ...result, url, urlSource: "configured" })),
      ...["share/tok", "/../wrong", "/share/tok#f", "/share/tok?x", "/site/tok", "//share/tok", "/share/a/b", "/share/../site/x/", 7]
        .map((sharePath) => ({ ...result, sharePath, urlSource: "request" })),
      ...[
        "https:files.example.com/share/tok", // parses, but not as written
        " https://files.example.com/share/tok",
        "https://files.example.com/share/tok ",
        "https://files.example.com/share/tok?x=1",
        "https://files.example.com/share/tok#f",
        "https://files.example.com/x/../share/tok",
        "https://files.example.com//share/tok",
        "https://files.example.com/site/tok", // a site without its slash
        "https://files.example.com/other/tok",
        "https://files.example.com/share/other", // not the response's sharePath
      ].map((url) => ({ ...result, url, urlSource: "configured" })),
      // A configured url without a sharePath, so it could not be matched.
      { ...result, url: "https://files.example.com/share/tok", sharePath: undefined, urlSource: "configured" },
      // Older servers (no urlSource) are validated too: a bad route, or a bad url when there is no route.
      ...["/../wrong", "/share/tok?x", "/site/tok", 7].map((sharePath) => ({ ...result, sharePath })),
      ...["not a url", "https://y/x", "https://y/share/z?x", 42].map((url) => ({ ...result, url, sharePath: undefined })),
      // A configured url whose sharePath is not a share route, so a suffix match could pick another token.
      ...["tok", "/tok", "share/othertok", 7].map((sharePath) => ({ ...result, url: "https://files.example.com/share/othertok", sharePath, urlSource: "configured" })),
    ]
    for (const r of bad) expect(() => resolveShareUrl("https://docs.internal", r as any), JSON.stringify(r)).toThrow(InvalidShareResponseError)
  })

  test("falls back to the server's url when there is no sharePath", () => {
    expect(resolveShareUrl("https://x", { url: "https://y/share/z", sharePath: "" })).toBe("https://y/share/z")
  })
})

describe("describeExpiry", () => {
  test("is human readable", () => {
    expect(describeExpiry(60)).toBe("1 minutes")
    expect(describeExpiry(1800)).toBe("30 minutes")
    expect(describeExpiry(3600)).toBe("1 hour")
    expect(describeExpiry(86400)).toBe("24 hours")
    expect(describeExpiry(604800)).toBe("7 days")
  })
})

describe("copyShareLink", () => {
  const realNavigator = globalThis.navigator
  const realClipboardItem = (globalThis as any).ClipboardItem
  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", { value: realNavigator, configurable: true })
    ;(globalThis as any).ClipboardItem = realClipboardItem
  })

  function stubClipboard() {
    const written: string[] = []
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async (t: string) => void written.push(t) } },
      configurable: true,
    })
    ;(globalThis as any).ClipboardItem = undefined
    return written
  }

  test("copies the link built from the endpoint and reports success", async () => {
    const written = stubClipboard()
    const client = { endpoint: "https://api.example", createShare: async () => result } as any
    expect((await copyShareLink(client, "org", "drive", "/a.md"))?.link).toBe("https://api.example/share/tok")
    expect(written).toEqual(["https://api.example/share/tok"])
    const shown = toasts.at(-1)!
    expect(shown.message).toBe("Share link copied")
    expect(shown.description).toContain("24 hours")
  })

  test("asks for a link that never expires with null and says so", async () => {
    const written = stubClipboard()
    const requested: unknown[] = []
    const client = {
      endpoint: "https://api.example",
      createShare: async (_o: string, _d: string, _p: string, options: unknown) => {
        requested.push(options)
        return { ...result, expiresIn: null, expiresAt: null }
      },
    } as any
    expect((await copyShareLink(client, "org", "drive", "/a.md", { expiresIn: null }))?.link).toBe("https://api.example/share/tok")
    expect(requested).toEqual([{ expiresIn: null }])
    expect(written).toEqual(["https://api.example/share/tok"])
    expect(toasts.at(-1)!.description).toBe("Anyone with the link can view it until it is revoked")
  })

  test("with ClipboardItem, a malformed response rejects the clipboard data and reports no success", async () => {
    const items: any[] = []
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { write: async (list: any[]) => void items.push(...list) } },
      configurable: true,
    })
    ;(globalThis as any).ClipboardItem = class {
      constructor(public data: Record<string, Promise<Blob>>) {}
    }
    const before = toasts.length
    // An older server (no urlSource) whose sharePath is not a share route: copied as-is before.
    const client = { endpoint: "https://docs.internal", createShare: async () => ({ ...result, sharePath: "/../wrong" }) } as any
    expect(await copyShareLink(client, "org", "drive", "/a.md")).toBeNull()
    expect(items).toHaveLength(1) // started inside the click, as Safari needs
    await expect(items[0].data["text/plain"]).rejects.toThrow()
    expect(toasts.slice(before).map((t) => t.kind)).toEqual(["error"])
  })

  test("a malformed response copies nothing and reports it", async () => {
    const written = stubClipboard()
    const client = { endpoint: "https://docs.internal", createShare: async () => ({ ...result, urlSource: false }) } as any
    expect(await copyShareLink(client, "org", "drive", "/a.md")).toBeNull()
    expect(written).toEqual([])
    expect(toasts.at(-1)).toMatchObject({ kind: "error", message: "Couldn't create a share link", description: "The server returned an invalid link." })
  })

  test("a folder copies the site link from sharePath", async () => {
    const written = stubClipboard()
    const site = { ...result, kind: "site" as const, url: "http://internal-host:7433/site/tok/", sharePath: "/site/tok/", path: "/reports" }
    const paths: string[] = []
    const client = {
      endpoint: "https://api.example",
      createShare: async (_org: string, _drive: string, path: string) => (paths.push(path), site),
    } as any
    expect((await copyShareLink(client, "org", "drive", "reports"))?.link).toBe("https://api.example/site/tok/")
    expect(paths).toEqual(["reports"])
    expect(written).toEqual(["https://api.example/site/tok/"])
    expect(toasts.at(-1)!.message).toBe("Site link copied")
  })

  test("passes the chosen expiry to the server, and none by default", async () => {
    stubClipboard()
    const calls: unknown[] = []
    const client = {
      endpoint: "https://api.example",
      createShare: async (_org: string, _drive: string, _path: string, options?: unknown) => (calls.push(options), result),
    } as any
    await copyShareLink(client, "org", "drive", "/a.md", { expiresIn: 3600 })
    await copyShareLink(client, "org", "drive", "/a.md")
    expect(calls).toEqual([{ expiresIn: 3600 }, {}])
  })

  test("asks for a generated password and returns it with the link", async () => {
    stubClipboard()
    const calls: unknown[] = []
    const client = {
      endpoint: "https://api.example",
      createShare: async (_o: string, _d: string, _p: string, options: unknown) => (
        calls.push(options), { ...result, protected: true, password: "ABCD-EFGH-JKMN-PQRS" }
      ),
    } as any
    const shared = await copyShareLink(client, "org", "drive", "/a.md", { expiresIn: 3600, generatePassword: true })
    expect(calls).toEqual([{ expiresIn: 3600, generatePassword: true }])
    expect(shared?.password).toBe("ABCD-EFGH-JKMN-PQRS")
    expect(toasts.at(-1)!.description).toBe("Anyone with the link and the password can view it for 24 hours")
  })

  test("an older server produces a clear message instead of a crash", async () => {
    const written = stubClipboard()
    const client = {
      endpoint: "https://api.example",
      createShare: async () => {
        throw new Error("Unknown operation: share-create")
      },
    } as any
    expect(await copyShareLink(client, "org", "drive", "/a.md")).toBeNull()
    expect(written).toEqual([])
    expect(toasts.at(-1)!.message).toBe("This server doesn't support share links yet")
  })

  test("other failures surface the server's message", async () => {
    stubClipboard()
    const client = {
      endpoint: "https://api.example",
      createShare: async () => {
        throw new Error("File not found: /a.md")
      },
    } as any
    expect(await copyShareLink(client, "org", "drive", "/a.md")).toBeNull()
    const shown = toasts.at(-1)!
    expect(shown.message).toBe("Couldn't create a share link")
    expect(shown.description).toBe("File not found: /a.md")
  })
})
