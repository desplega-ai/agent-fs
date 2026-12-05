import { expect, test, type Page } from "@playwright/test"

type Status = "active" | "expired" | "exhausted" | "revoked"
interface Link {
  id: string
  driveId: string
  path: string
  kind: "file" | "site"
  status: Status
  createdBy: string
  expiresAt: string | null
  /** Unset on a revoked link models one revoked before revokers were recorded. */
  revokedBy?: string
  protected?: boolean
}

const DRIVES: Record<string, string> = { drive: "QA", other: "Research" }
const ME = "qa"

/**
 * Production app shell against deterministic API fixtures; no live account.
 * The fixture keeps share links in memory, answers `share-list` the way the
 * server does (exact + covering for a path, the caller's own links for
 * `mine`), and records every share op with the drive it was sent to.
 */
async function installFixture(page: Page, features = ["share-links", "share-no-expiry", "share-list"]) {
  const links: Link[] = []
  const calls: string[] = []
  let minted = 0
  await page.addInitScript(() => {
    localStorage.setItem("agent-fs-credentials", JSON.stringify([
      { id: "qa", name: "QA", endpoint: "http://fixture.test", apiKey: "fixture" },
    ]))
    localStorage.setItem("agent-fs-active-credential", "qa")
  })
  await page.route("http://fixture.test/**", async route => {
    const url = new URL(route.request().url())
    let json: unknown
    if (url.pathname === "/auth/me") json = { userId: ME, email: "qa@example.test", displayName: "QA", defaultOrgId: "org", defaultDriveId: "drive" }
    else if (url.pathname === "/orgs") json = { orgs: [{ id: "org", name: "QA" }] }
    // The caller admins the "drive" drive only.
    else if (url.pathname.endsWith("/drives") && url.searchParams.get("scope") === "manageable") json = { drives: [{ id: "drive", name: DRIVES.drive, isDefault: true, myRole: "admin" }] }
    else if (url.pathname.endsWith("/drives")) json = { drives: Object.entries(DRIVES).map(([id, name]) => ({ id, name, orgId: "org" })) }
    else if (url.pathname === "/health") json = { ok: true, version: "test", features }
    else if (url.pathname.endsWith("/ops")) {
      const body = route.request().postDataJSON()
      const norm = body.path ? `/${String(body.path).replace(/^\/+|\/+$/g, "")}` : "/"
      switch (body.op) {
        case "ls": json = { entries: norm === "/" ? [{ name: "docs", type: "directory", size: 0 }] : [{ name: "a.md", type: "file", size: 4, modifiedAt: "2026-10-01T10:00:00.000Z" }] }; break
        case "stat": json = { path: norm, size: 4, contentType: "text/markdown", author: "qa", currentVersion: 1, createdAt: "2026-10-01", modifiedAt: "2026-10-01", isDeleted: false }; break
        case "cat": json = { content: "# A\n", totalLines: 1, truncated: false }; break
        case "comment-list": json = { comments: [] }; break
        case "comment-notification-list": json = { notifications: [], unreadCount: 0 }; break
        case "favorite-list": json = { favorites: [] }; break
        case "share-create": {
          minted += 1
          const id = `new-${minted}`
          const secret = body.generatePassword ? " generate" : body.password ? ` password=${body.password}` : ""
          calls.push(`create ${body.driveId} ${norm}${secret}`)
          const isProtected = Boolean(body.generatePassword || body.password)
          links.unshift({ id, driveId: body.driveId, path: norm, kind: "file", status: "active", createdBy: ME, expiresAt: "2026-11-06T12:00:00.000Z", protected: isProtected })
          json = {
            url: `http://fixture.test/share/tok${minted}`, sharePath: `/share/tok${minted}`, expiresAt: "2026-11-06T12:00:00.000Z", expiresIn: 86400, kind: "file",
            protected: isProtected, ...(body.generatePassword && { password: "ABCD-EFGH-JKMN-PQRS" }),
          }
          break
        }
        case "share-list": {
          calls.push(`list ${body.scope ?? "drive"} ${body.driveId}${body.path ? ` ${norm}` : ""}`)
          const covers = (l: Link) => l.kind === "site" && (l.path === "/" || norm.startsWith(`${l.path}/`))
          const rows = links
            .filter((l) => body.includeInactive || l.status === "active")
            .filter((l) => body.scope === "mine"
              ? l.createdBy === ME
              : l.driveId === body.driveId && (!body.path || l.path === norm || covers(l)))
            .map((l) => ({
              id: l.id,
              drive: { id: l.driveId, name: DRIVES[l.driveId] },
              path: l.path,
              kind: l.kind,
              ...(body.path && body.scope !== "mine" ? { relation: l.path === norm ? "exact" : "covering" } : {}),
              status: l.status,
              createdAt: "2026-11-05T10:00:00.000Z",
              createdBy: { userId: l.createdBy, email: `${l.createdBy}@example.test`, displayName: l.createdBy === ME ? "QA" : "Bo" },
              expiresAt: l.expiresAt,
              views: 2,
              maxViews: null,
              protected: Boolean(l.protected),
              lastViewedAt: null,
              revokedAt: l.status === "revoked" ? "2026-11-05T11:00:00.000Z" : null,
              revokedBy: l.revokedBy ? { userId: l.revokedBy, email: `${l.revokedBy}@example.test`, displayName: l.revokedBy === ME ? "QA" : "Bo" } : null,
              canRevoke: true,
            }))
          json = { shares: rows, total: rows.length, limit: 100, offset: 0, scope: body.scope ?? "drive", visibility: body.scope === "mine" ? "own" : "all" }
          break
        }
        case "share-revoke": {
          calls.push(`revoke ${body.driveId} ${body.id}`)
          const link = links.find((l) => l.id === body.id && l.driveId === body.driveId && l.status === "active")
          if (link) Object.assign(link, { status: "revoked", revokedBy: ME })
          json = { revoked: link ? 1 : 0, ids: link ? [link.id] : [] }
          break
        }
        default: return route.abort()
      }
    } else return route.abort()
    await route.fulfill({ json })
  })
  return { links, calls }
}

function seed(links: Link[]) {
  links.push(
    { id: "exact-1", driveId: "drive", path: "/docs/a.md", kind: "file", status: "active", createdBy: ME, expiresAt: "2026-11-06T12:00:00.000Z" },
    { id: "exact-2", driveId: "drive", path: "/docs/a.md", kind: "file", status: "active", createdBy: "bo", expiresAt: null },
    { id: "site-1", driveId: "drive", path: "/docs", kind: "site", status: "active", createdBy: ME, expiresAt: "2026-11-08T12:00:00.000Z" },
    { id: "other-1", driveId: "other", path: "/paper.md", kind: "file", status: "active", createdBy: ME, expiresAt: null, protected: true },
  )
}

async function openShareDialog(page: Page) {
  await page.goto("/file/~/org/drive/docs/a.md")
  await page.getByRole("button", { name: "Share", exact: true }).first().click()
  return page.getByRole("dialog")
}

// Fixed locale and zone so the audit times are exact: 10:00Z renders as 11:00 AM in Madrid (CET).
test.use({ locale: "en-US", timezoneId: "Europe/Madrid" })

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 844 })
})

test("the share dialog lists exact and covering links and revokes one", async ({ page }) => {
  const { links, calls } = await installFixture(page)
  seed(links)
  const dialog = await openShareDialog(page)
  const list = dialog.getByRole("region", { name: "Existing links" })
  await expect(list.getByText("Existing links (3)")).toBeVisible()
  await expect(list.getByText("Shared via folder /docs")).toBeVisible()
  await expect(list.getByText("Never expires")).toBeVisible()
  await expect(list.getByText("Created Nov 5, 2026, 11:00 AM by Bo")).toBeVisible()
  await expect(list.getByText("Created Nov 5, 2026, 11:00 AM by you").first()).toBeVisible()
  expect(calls).toContain("list drive drive /docs/a.md")

  await list.getByRole("button", { name: "Revoke link" }).first().click()
  await list.getByRole("button", { name: "Confirm revoke link" }).click()
  await expect(list.getByText("Existing links (2)")).toBeVisible()
  expect(calls).toContain("revoke drive exact-1")

  // The revoked link is still there under "Show inactive".
  await list.getByRole("switch").click()
  await expect(list.getByText("Revoked", { exact: true })).toBeVisible()
  // A revoked row says who revoked it and when, not the expiry it never reached.
  await expect(list.getByText("Revoked Nov 5, 2026, 12:00 PM by you")).toBeVisible()
  await expect(list.getByText(/^Expires /)).toHaveCount(1)
})

test("a drive admin lists every member's links with who created and who revoked each", async ({ page }) => {
  const { links, calls } = await installFixture(page)
  seed(links)
  links.push(
    { id: "bo-revoked", driveId: "drive", path: "/docs/b.md", kind: "file", status: "revoked", createdBy: "bo", expiresAt: null, revokedBy: ME },
    { id: "legacy", driveId: "drive", path: "/docs/c.md", kind: "file", status: "revoked", createdBy: "bo", expiresAt: null },
  )
  await page.goto("/shares/~/org/drive")
  const list = page.getByRole("list", { name: "Shared links" })
  await expect(list.getByRole("listitem")).toHaveCount(3)
  await expect(list.getByText(/by Bo/)).toHaveCount(0)

  await page.getByRole("switch").click()
  await expect(page.getByText("Links every member created in this drive.")).toBeVisible()
  await expect(list.getByRole("listitem")).toHaveCount(3)
  expect(calls).toContain("list drive drive")
  await expect(list.getByRole("listitem").filter({ hasText: "/paper.md" })).toHaveCount(0)
  await expect(list.getByText("Created Nov 5, 2026, 11:00 AM by Bo")).toBeVisible()

  await page.getByRole("radio", { name: "All" }).or(page.getByRole("button", { name: "All", exact: true })).first().click()
  await expect(list.getByRole("listitem")).toHaveCount(5)
  const boRow = list.getByRole("listitem").filter({ hasText: "/docs/b.md" })
  await expect(boRow.getByText("Created Nov 5, 2026, 11:00 AM by Bo")).toBeVisible()
  await expect(boRow.getByText("Revoked Nov 5, 2026, 12:00 PM by you")).toBeVisible()
  // Revoked before revokers were recorded: the time, no name.
  await expect(list.getByRole("listitem").filter({ hasText: "/docs/c.md" }).getByText("Revoked Nov 5, 2026, 12:00 PM", { exact: true })).toBeVisible()
})

test("creating a link adds it to the dialog list", async ({ page }) => {
  const { calls } = await installFixture(page)
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const dialog = await openShareDialog(page)
  await expect(dialog.getByRole("region", { name: "Existing links" })).toHaveCount(0)
  // No share-passwords feature: no password choice.
  await expect(dialog.getByText("Password", { exact: true })).toHaveCount(0)
  await dialog.getByRole("button", { name: "Copy link" }).click()
  await expect(dialog.getByRole("region", { name: "Existing links" }).getByText("Existing links (1)")).toBeVisible()
  expect(calls).toContain("create drive /docs/a.md")
})

test("a file link can carry a generated or typed password, and the list shows the lock badge", async ({ page }) => {
  const { calls } = await installFixture(page, ["share-links", "share-no-expiry", "share-list", "share-passwords"])
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const dialog = await openShareDialog(page)
  const choice = (name: string) => dialog.getByRole("radio", { name }).or(dialog.getByRole("button", { name, exact: true })).first()

  await choice("Generate one").click()
  await expect(dialog.getByText(/different channel than the link/)).toBeVisible()
  await dialog.getByRole("button", { name: "Copy link" }).click()
  expect(calls).toContain("create drive /docs/a.md generate")
  await expect(dialog.getByRole("textbox", { name: "Password", exact: true })).toHaveValue("ABCD-EFGH-JKMN-PQRS")
  await expect(dialog.getByText(/shown only now/)).toBeVisible()
  await dialog.getByRole("button", { name: "Copy password" }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("ABCD-EFGH-JKMN-PQRS")
  await expect(dialog.getByRole("region", { name: "Existing links" }).getByText("Password", { exact: true })).toBeVisible()

  // A new choice drops the minted link and its password from view.
  await choice("Type my own").click()
  await expect(dialog.getByRole("textbox", { name: "Password", exact: true })).toHaveCount(0)
  const input = dialog.getByLabel("Password for the link")
  await input.fill("short")
  await expect(dialog.getByRole("button", { name: "Copy link" })).toBeDisabled()
  await input.fill("correct horse battery")
  await dialog.getByRole("button", { name: "Copy link" }).click()
  expect(calls).toContain("create drive /docs/a.md password=correct horse battery")
  await expect(dialog.getByRole("textbox", { name: "Password", exact: true })).toHaveValue("correct horse battery")
})

test("the Shared links page marks password links", async ({ page }) => {
  const { links } = await installFixture(page)
  seed(links)
  await page.goto("/shares/~/org/drive")
  const list = page.getByRole("list", { name: "Shared links" })
  await expect(list.getByRole("listitem").filter({ hasText: "/paper.md" }).getByText("Password", { exact: true })).toBeVisible()
  await expect(list.getByText("Password", { exact: true })).toHaveCount(1)
})

test("the Shared links page lists links from every drive and revokes on the link's own drive", async ({ page }) => {
  const { links, calls } = await installFixture(page)
  seed(links)
  await page.goto("/files")
  await page.getByRole("button", { name: /QA/ }).last().click()
  await page.getByRole("menuitem", { name: "Shared links" }).click()
  await expect(page).toHaveURL(/\/shares\/QA\/QA$/)

  const list = page.getByRole("list", { name: "Shared links" })
  await expect(list.getByRole("listitem")).toHaveCount(3)
  await expect(list.getByText("/paper.md")).toBeVisible()
  await expect(list.getByText("Research")).toBeVisible()

  // Revoke the row in the other drive: the request names that drive, not the active one.
  const row = list.getByRole("listitem").filter({ hasText: "/paper.md" })
  await row.getByRole("button", { name: "Revoke link to /paper.md" }).click()
  await row.getByRole("button", { name: "Confirm revoke link to /paper.md" }).click()
  await expect(list.getByRole("listitem")).toHaveCount(2)
  expect(calls).toContain("revoke other other-1")

  await page.getByRole("radio", { name: "All" }).or(page.getByRole("button", { name: "All", exact: true })).first().click()
  await expect(list.getByRole("listitem")).toHaveCount(3)
  await expect(list.getByRole("listitem").filter({ hasText: "/paper.md" }).getByText("Revoked", { exact: true })).toBeVisible()

  // Drive filter narrows the loaded rows.
  await page.getByRole("combobox", { name: "Drive" }).selectOption({ label: "Research" })
  await expect(list.getByRole("listitem")).toHaveCount(1)
})

test("servers without share-list get no menu item, no dialog list and no request", async ({ page }) => {
  const { links, calls } = await installFixture(page, ["share-links"])
  seed(links)
  const dialog = await openShareDialog(page)
  await expect(dialog.getByRole("button", { name: "Copy link" })).toBeVisible()
  await expect(dialog.getByRole("region", { name: "Existing links" })).toHaveCount(0)
  await page.goto("/files")
  await page.getByRole("button", { name: /QA/ }).last().click()
  await expect(page.getByRole("menuitem", { name: "API keys" })).toBeVisible()
  await expect(page.getByRole("menuitem", { name: "Shared links" })).toHaveCount(0)
  expect(calls.filter((c) => c.startsWith("list"))).toEqual([])
})

test("the Shared links page fits a 390 px phone", async ({ page }) => {
  const { links } = await installFixture(page)
  seed(links)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/shares/~/org/drive")
  await expect(page.getByRole("list", { name: "Shared links" }).getByRole("listitem")).toHaveCount(3)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})
