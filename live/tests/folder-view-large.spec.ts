import { expect, test, type Page } from "@playwright/test"

type Entry = { name: string; type: "file" | "directory"; size: number; modifiedAt?: string }

const pad = (n: number) => String(n).padStart(5, "0")
const files = (count: number): Entry[] =>
  Array.from({ length: count }, (_, i) => ({ name: `file-${pad(i)}.md`, type: "file", size: 8, modifiedAt: "2026-10-01T10:00:00.000Z" }))
const listings: Record<string, Entry[]> = { "": files(1000), big: files(10_000), small: files(100) }

async function open(page: Page, folder: string, view: "list" | "grid" = "list") {
  await page.addInitScript((view) => {
    localStorage.setItem("agent-fs-credentials", JSON.stringify([
      { id: "qa", name: "QA", endpoint: "http://fixture.test", apiKey: "fixture" },
    ]))
    localStorage.setItem("agent-fs-active-credential", "qa")
    localStorage.setItem("liveui:browser:view", JSON.stringify(view))
  }, view)
  await page.route("http://fixture.test/**", async route => {
    const url = new URL(route.request().url())
    let json: unknown
    if (url.pathname === "/auth/me") json = { userId: "qa", email: "qa@example.test", defaultOrgId: "org", defaultDriveId: "drive" }
    else if (url.pathname === "/orgs") json = { orgs: [{ id: "org", name: "QA" }] }
    else if (url.pathname.endsWith("/drives")) json = { drives: [{ id: "drive", name: "QA", orgId: "org" }] }
    else if (url.pathname === "/health") json = { ok: true, version: "test", features: ["favorites"] }
    else if (url.pathname.endsWith("/ops")) {
      const { op, path } = route.request().postDataJSON()
      const folderPath = String(path ?? "").replace(/^\/+|\/+$/g, "")
      if (op === "ls") json = { entries: listings[folderPath] ?? [] }
      else if (op === "favorite-list") json = { favorites: [] }
      else if (op === "recent") json = { entries: files(8).map((f) => ({ path: `/${f.name}`, version: 1, operation: "write", author: "qa", createdAt: f.modifiedAt })) }
      else if (op === "comment-notification-list") json = { notifications: [], unreadCount: 0 }
      else return route.abort()
    } else return route.abort()
    await route.fulfill({ json })
  })
  await page.goto(`/file/~/org/drive/${folder}`)
  const region = page.getByRole("region", { name: "Folder" })
  await expect(region.getByRole("button", { name: /^file-00000\.md/ }).last()).toBeVisible()
  return { region, scroller: region.locator(".overflow-y-auto"), items: region.locator("[data-index]") }
}

/** Rows cover the viewport from `headingHeight` down. A grid row under one-line names leaves 27 px; a missing row leaves more. */
async function expectNoGap(page: Page, headingHeight = 0) {
  const gaps = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[aria-label^="Folder"] .overflow-y-auto')!
    const view = scroller.getBoundingClientRect()
    const boxes = [...scroller.querySelectorAll("[data-index]")].map((el) => el.getBoundingClientRect())
    const rows = [...new Map(boxes.map((b) => [Math.round(b.top), b])).values()].sort((a, b) => a.top - b.top)
    const seen = rows.filter((b) => b.bottom > view.top && b.top < view.bottom)
    return { first: seen[0].top - view.top, last: view.bottom - seen[seen.length - 1].bottom, jumps: seen.slice(1).map((b, i) => b.top - seen[i].bottom).filter((d) => d > 28 || d < -1) }
  })
  expect(gaps.jumps).toEqual([])
  expect(gaps.first).toBeLessThanOrEqual(headingHeight + 28)
  expect(gaps.last).toBeLessThanOrEqual(28)
}

test.beforeEach(async ({ page }) => {
  listings.big = files(10_000)
  await page.setViewportSize({ width: 1280, height: 844 })
})

for (const view of ["list", "grid"] as const) {
  test(`a folder with 10,000 files mounts only the rows near the viewport (${view})`, async ({ page }) => {
    const { region, scroller, items } = await open(page, "big/", view)
    await expect(region.getByText("(10000 items)")).toBeVisible()
    expect(await items.count()).toBeLessThan(120)
    await page.screenshot({ path: `test-results/folder-view-large-${view}.png` })

    await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight / 2 }))
    await expect(region.getByRole("button", { name: /^file-05000\.md/ })).toBeAttached()
    await expectNoGap(page)

    await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight }))
    const last = region.getByRole("button", { name: /^file-09999\.md/ })
    await expect(last).toBeInViewport()
    expect(await items.count()).toBeLessThan(120)
    await last.click()
    await expect(page).toHaveURL(/file-09999\.md$/)
  })
}

for (const view of ["list", "grid"] as const) {
  test(`a folder with 100 files mounts every name, for find in page (${view})`, async ({ page }) => {
    const { region } = await open(page, "small/", view)
    await expect(region.getByRole("button", { name: /^file-\d+\.md/ })).toHaveCount(100)
  })

  test(`focus survives scrolling away, and Tab goes to the next file (${view})`, async ({ page }) => {
    const { region, scroller } = await open(page, "big/", view)
    const file = (n: number) => region.getByRole("button", { name: new RegExp(`^file-${pad(n)}\\.md`) })
    await file(3).focus()
    await scroller.evaluate((el) => el.scrollTo({ top: 100_000 }))
    await expect(file(3)).not.toBeInViewport()
    await expect(file(3)).toBeFocused()
    await page.keyboard.press("Tab") // the star of the same file
    await page.keyboard.press("Tab")
    await expect(file(4)).toBeFocused()
    await expect(file(4)).toBeInViewport()
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(/file-00004\.md$/)
  })
}

test("the drive root scrolls its files below Recently changed without gaps", async ({ page }) => {
  const { region, scroller } = await open(page, "")
  await expect(region.getByRole("button", { name: "Recently changed" })).toBeVisible()
  await scroller.evaluate((el) => el.scrollTo({ top: 5_000 }))
  await expect(region.getByRole("button", { name: /^file-00150\.md/ })).toBeAttached()
  await expectNoGap(page)
  await scroller.evaluate((el) => el.scrollTo({ top: 0 }))
  await region.getByRole("button", { name: "Recently changed" }).click()
  await expectNoGap(page, 80)
})

test("switching between list and grid keeps the scroll offset", async ({ page }) => {
  const { region, scroller } = await open(page, "big/")
  await scroller.evaluate((el) => el.scrollTo({ top: 5_000 }))
  await region.getByRole("button", { name: "Grid view" }).click()
  await expect(region.getByRole("button", { name: /^file-00200\.md/ })).toBeAttached()
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(5_000)
  await expectNoGap(page)
})

test("a narrower grid re-flows and keeps the same files in view", async ({ page }) => {
  const { region, scroller, items } = await open(page, "big/", "grid")
  const columns = () => items.evaluateAll((els) => new Set(els.map((el) => Math.round(el.getBoundingClientRect().left))).size)
  const firstInView = () => page.evaluate(() => {
    const top = document.querySelector('[aria-label^="Folder"] .overflow-y-auto')!.getBoundingClientRect().top
    const seen = [...document.querySelectorAll<HTMLElement>("[data-index]")].filter((el) => el.getBoundingClientRect().bottom > top)
    return Math.min(...seen.map((el) => Number(el.dataset.index)))
  })
  await scroller.evaluate((el) => el.scrollTo({ top: 20_000 }))
  await expect.poll(firstInView).toBeGreaterThan(500)
  const [wide, first] = [await columns(), await firstInView()]
  await region.getByRole("button", { name: new RegExp(`^file-${pad(first + wide)}\\.md`) }).focus()
  await page.setViewportSize({ width: 800, height: 844 })
  await expect.poll(columns).toBeLessThan(wide)
  await expect.poll(async () => Math.abs(await firstInView() - first)).toBeLessThan(wide)
  await expect(region.getByRole("button", { name: new RegExp(`^file-${pad(first + wide)}\\.md`) })).toBeFocused()
  await expectNoGap(page)
})

test("a file added at the top moves the grid by one place, not more", async ({ page }) => {
  const { region, scroller } = await open(page, "big/", "grid")
  await scroller.evaluate((el) => el.scrollTo({ top: 5_000 }))
  await expect(region.getByRole("button", { name: /^file-00200\.md/ })).toBeAttached()
  listings.big = [{ name: "added.md", type: "file", size: 8 }, ...files(10_000)]
  // A stale listing refetches when the tab gets focus.
  await page.evaluate(() => {
    const now = Date.now
    Date.now = () => now() + 120_000
    window.dispatchEvent(new Event("visibilitychange"))
  })
  await expect(region.getByText("(10001 items)")).toBeVisible()
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(5_000)
  await expectNoGap(page)
})
