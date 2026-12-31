import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { AgentFsClient } from "../../api/client"

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function setup(signed: { url: string; expiresAt: string; kind?: "presigned" | "app" }, body: BodyInit = "bytes", contentType = "image/png") {
  const client = new AgentFsClient({ endpoint: "https://fs.example", apiKey: "key" })
  const callOp = spyOn(client, "callOp").mockResolvedValue(signed as never)
  const requests: { url: string; init?: RequestInit }[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    requests.push({ url: String(url), init })
    init?.signal?.throwIfAborted()
    return new Response(body, { headers: { "Content-Type": contentType } })
  }) as unknown as typeof fetch
  return { client, callOp, requests }
}

describe("fetchableUrl", () => {
  test("a presigned URL is returned as-is, with no raw read", async () => {
    const { client, requests } = setup({ url: "https://bucket.example/a.png?sig=1", expiresAt: "2030-01-01T00:00:00Z" })

    const result = await client.fetchableUrl("org", "drive", "/a.png")

    expect(result).toEqual({ url: "https://bucket.example/a.png?sig=1", expiresAt: "2030-01-01T00:00:00Z", objectUrl: false })
    expect(requests).toEqual([])
  })

  test("an app link is read through the authenticated raw route into an object URL", async () => {
    const { client, requests } = setup({ url: "https://app.example/file/~/org/drive/a.png", expiresAt: "", kind: "app" })

    const result = await client.fetchableUrl("org", "drive", "/a.png")

    expect(result.objectUrl).toBe(true)
    expect(result.url.startsWith("blob:")).toBe(true)
    expect(requests.map((r) => r.url)).toEqual([client.getRawUrl("org", "drive", "/a.png")])
    expect(requests[0].init?.headers).toEqual({ Authorization: "Bearer key" })
    expect(requests[0].init?.cache).toBe("no-store")
    URL.revokeObjectURL(result.url)
  })

  test("type replaces the stored type on the object URL", async () => {
    const { client } = setup({ url: "https://app.example/file/~/org/drive/a.pdf", expiresAt: "", kind: "app" })
    const created = spyOn(URL, "createObjectURL")

    const plain = await client.fetchableUrl("org", "drive", "/a.pdf")
    const typed = await client.fetchableUrl("org", "drive", "/a.pdf", { type: "application/pdf" })

    expect((created.mock.calls[0][0] as Blob).type).toBe("image/png")
    expect((created.mock.calls[1][0] as Blob).type).toBe("application/pdf")
    expect(await (created.mock.calls[1][0] as Blob).text()).toBe("bytes")
    created.mockRestore()
    URL.revokeObjectURL(plain.url)
    URL.revokeObjectURL(typed.url)
  })

  test.each(["image/svg+xml", "image/svg+xml; charset=utf-8"])("%s becomes a data: URL with the same bytes", async (contentType) => {
    // 0xE9 alone is not valid UTF-8: the bytes must not go through a text decode.
    const bytes = new Uint8Array([...new TextEncoder().encode("<svg>"), 0xe9])
    const { client } = setup({ url: "https://app.example/file/~/org/drive/a.svg", expiresAt: "", kind: "app" }, bytes, contentType)

    const { url } = await client.fetchableUrl("org", "drive", "/a.svg")

    const [head, data] = url.split(",")
    expect(head).toBe("data:image/svg+xml;base64")
    expect(Uint8Array.from(atob(data), (c) => c.charCodeAt(0))).toEqual(bytes)
  })

  test.each([
    ["image/png", "image/png"],
    ["audio/mpeg", "audio/mpeg"],
    ["video/mp4", "video/mp4"],
    ["text/html", "application/octet-stream"],
    ["application/xml", "application/octet-stream"],
    ["application/xhtml+xml", "application/octet-stream"],
    ["image/other+xml", "application/octet-stream"],
  ])("a stored %s gets an object URL typed %s", async (stored, expected) => {
    const { client } = setup({ url: "https://app.example/file/~/org/drive/a", expiresAt: "", kind: "app" }, "bytes", stored)
    const created = spyOn(URL, "createObjectURL")

    const { url } = await client.fetchableUrl("org", "drive", "/a")

    const blob = created.mock.calls[0][0] as Blob
    created.mockRestore()
    URL.revokeObjectURL(url)
    expect(blob.type).toBe(expected)
    expect(await blob.text()).toBe("bytes")
  })

  test("the signal reaches both the signed-url op and the raw read", async () => {
    const { client, callOp, requests } = setup({ url: "https://app.example/file/~/org/drive/a.png", expiresAt: "", kind: "app" })
    const controller = new AbortController()

    const result = await client.fetchableUrl("org", "drive", "/a.png", { signal: controller.signal })

    expect(callOp.mock.calls[0][4]).toEqual({ signal: controller.signal })
    expect(requests[0].init?.signal).toBe(controller.signal)
    URL.revokeObjectURL(result.url)
  })

  test("an aborted read rejects instead of minting an object URL", async () => {
    const { client } = setup({ url: "https://app.example/file/~/org/drive/a.png", expiresAt: "", kind: "app" })
    const controller = new AbortController()
    controller.abort()

    await expect(client.fetchableUrl("org", "drive", "/a.png", { signal: controller.signal })).rejects.toThrow()
  })
})
