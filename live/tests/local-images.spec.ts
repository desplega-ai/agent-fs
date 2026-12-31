import { expect, test, type Page } from "@playwright/test"

// A backend without presigned URLs (local storage) answers `signed-url` with an
// `app` link, so the viewer reads the image through the raw route.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
// The script puts the origin of its document in the title.
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="red"/><script>document.title="svg "+location.origin</script></svg>'
const raw: Record<string, { body: string | Buffer; contentType: string }> = {
  "pic.png": { body: png, contentType: "image/png" },
  "pic.svg": { body: svg, contentType: "image/svg+xml" },
  "page.html": { body: "<script>document.title='html '+location.origin</script>", contentType: "text/html" },
}
const doc = "# Images\n\n![svg](pic.svg)\n\n![page](page.html)\n"

async function installFixture(page: Page) {
  await page.addInitScript(() => {
    if (location.protocol !== "http:") return
    localStorage.setItem("agent-fs-credentials", JSON.stringify([
      { id: "qa", name: "QA", endpoint: "http://fixture.test", apiKey: "fixture" },
    ]))
    localStorage.setItem("agent-fs-active-credential", "qa")
  })
  await page.route("http://fixture.test/**", async route => {
    const url = new URL(route.request().url())
    const file = /^\/orgs\/org\/drives\/drive\/files\/(.+)\/raw$/.exec(url.pathname)?.[1]
    let json: unknown
    if (file) return route.fulfill(raw[decodeURIComponent(file)] ?? { body: doc, contentType: "text/markdown" })
    if (url.pathname === "/content") return route.fulfill({ body: doc, contentType: "text/plain" })
    if (url.pathname === "/auth/me") json = { userId: "qa", email: "qa@example.test", defaultOrgId: "org", defaultDriveId: "drive" }
    else if (url.pathname === "/orgs") json = { orgs: [{ id: "org", name: "QA" }] }
    else if (url.pathname.endsWith("/drives")) json = { drives: [{ id: "drive", name: "QA", orgId: "org" }] }
    else if (url.pathname.endsWith("/members")) json = { members: [] }
    else if (url.pathname === "/health") json = { status: "ok" }
    else if (url.pathname.endsWith("/ops")) {
      const { op, path } = route.request().postDataJSON()
      switch (op) {
        case "stat": json = { path, size: 100, contentType: raw[path]?.contentType ?? "text/markdown", author: "qa", currentVersion: 1, createdAt: "2026-01-01", modifiedAt: "2026-01-01", isDeleted: false }; break
        case "signed-url": json = path in raw ? { url: `http://fixture.test/file/~/org/drive/${path}`, kind: "app" } : { url: "http://fixture.test/content" }; break
        case "comment-list": json = { comments: [] }; break
        case "comment-notification-list": json = { notifications: [], unreadCount: 0 }; break
        case "ls": json = { entries: [] }; break
        case "tree": json = { tree: [] }; break
        default: return route.abort()
      }
    } else return route.abort()
    await route.fulfill({ json })
  })
}

/** The title of `url` opened as its own page, as "Open image in new tab" does. */
async function titleInNewTab(page: Page, url: string) {
  const tab = await page.context().newPage()
  await tab.goto(url).catch(() => {}) // a type the browser downloads rejects here
  await tab.waitForTimeout(300)
  const title = await tab.title()
  await tab.close()
  return title
}

const naturalWidth = (img: HTMLImageElement) => img.naturalWidth

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 })
  await installFixture(page)
})

test("a PNG read through the raw route shows from an object URL", async ({ page }) => {
  await page.goto("/file/~/org/drive/pic.png")
  const img = page.locator('img[alt="pic.png"]')
  await expect(img).toHaveAttribute("src", /^blob:/)
  await expect.poll(() => img.evaluate(naturalWidth)).toBe(1)
})

for (const [view, path, alt] of [["the image viewer", "pic.svg", "pic.svg"], ["a markdown document", "doc.md", "svg"]]) {
  test(`an SVG read through the raw route shows in ${view} and opens outside the app's origin`, async ({ page, baseURL }) => {
    await page.goto(`/file/~/org/drive/${path}`)
    const img = page.locator(`img[alt="${alt}"]`)
    await expect.poll(() => img.evaluate(naturalWidth)).toBe(40)
    expect(await titleInNewTab(page, (await img.getAttribute("src"))!)).not.toContain(baseURL!)
  })
}

test("a page used as a markdown image does not open in the app's origin", async ({ page, baseURL }) => {
  await page.goto("/file/~/org/drive/doc.md")
  const img = page.locator('img[alt="page"]')
  await expect(img).toHaveAttribute("src", /^blob:/)
  expect(await titleInNewTab(page, (await img.getAttribute("src"))!)).not.toContain(baseURL!)
})
