import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { Root } from "react-dom/client"

GlobalRegistrator.register({ url: "http://localhost/" })
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const { act } = await import("react")
const { createRoot } = await import("react-dom/client")
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query")

const selectFile = mock(() => {})
const callOp = mock()
mock.module("@/contexts/auth", () => ({
  useAuth: () => ({ orgId: "org", driveId: "drive", driveName: "default", client: { callOp } }),
}))
mock.module("@/contexts/browser", () => ({ useBrowser: () => ({ selectFile }) }))
const { SearchModal } = await import("../search/SearchModal")

let root: Root
let client: InstanceType<typeof QueryClient>
const host = document.createElement("div")
document.body.append(host)

async function mount(folder = "", matches = ["/one.md", "/two.md"], refresh?: Promise<unknown>) {
  const ranked = Promise.withResolvers<unknown>()
  callOp.mockImplementation(async (_org, op) => {
    if (op === "fts") return refresh ?? { matches: matches.map(path => ({ path, snippet: "profile" })) }
    if (op === "search") return ranked.promise
    throw new Error(`Unexpected op ${op}`)
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (refresh) {
    client.setQueryData(["fts", "org", "drive", '"profile" OR "card"', undefined], {
      matches: matches.map(path => ({ path, snippet: "profile" })),
    })
  }
  root = createRoot(host)
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <SearchModal initialFolder={folder} initialQuery="profile card" onOpenChange={() => {}} />
    </QueryClientProvider>,
  ))
  await flush()
  return ranked
}

async function flush() {
  await act(async () => { await Bun.sleep(20) })
}

function paths() {
  return Array.from(document.querySelectorAll("[data-result-row]"), row => row.textContent)
}

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  callOp.mockReset()
  selectFile.mockClear()
})

afterAll(async () => {
  mock.restore()
  await GlobalRegistrator.unregister()
})

test("shows keyword matches before Hybrid finishes, then uses the server order", async () => {
  const ranked = await mount()
  expect(callOp.mock.calls.find(c => c[1] === "fts")?.[2]).toEqual({ pattern: '"profile" OR "card"' })
  expect(paths()[0]).toContain("one.md")
  expect(document.body.textContent).toContain("Keyword matches")
  ranked.resolve({ results: [{ path: "/ranked.pdf", page: 4, score: 0.9 }] })
  await flush()
  expect(paths()).toHaveLength(1)
  expect(paths()[0]).toContain("ranked.pdf")
  expect(document.body.textContent).not.toContain("Keyword matches")
})

test("keyboard navigation holds the selected file steady as Hybrid finishes", async () => {
  const ranked = await mount()
  const key = (key: string) => act(() => {
    document.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
  })
  key("ArrowDown")
  ranked.resolve({ results: [{ path: "/ranked.pdf" }] })
  await flush()
  expect(document.body.textContent).toContain("Show Hybrid results")
  key("Enter")
  expect(selectFile).toHaveBeenCalledWith("/two.md", { page: undefined })
})

test("keeps the selected cached row when keywords refresh after Hybrid", async () => {
  const refresh = Promise.withResolvers<unknown>()
  const ranked = await mount("", ["/one.md", "/two.md"], refresh.promise)
  const input = document.querySelector("input")!
  const key = (key: string) => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
  })
  expect(paths()[0]).toContain("one.md")
  key("ArrowDown")
  ranked.resolve({ results: [{ path: "/ranked.pdf" }] })
  await flush()
  refresh.resolve({ matches: ["/new.md", "/one.md", "/two.md"].map(path => ({ path, snippet: "profile" })) })
  await flush()
  expect(paths()).toHaveLength(2)
  key("Enter")
  expect(selectFile).toHaveBeenCalledWith("/two.md", { page: undefined })
  await act(async () => Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Show Hybrid results")!.click())
  expect(paths()[0]).toContain("ranked.pdf")
})

test("an empty keyword list waits for semantic matches", async () => {
  const ranked = await mount("", [])
  expect(document.body.textContent).not.toContain("No results")
  ranked.resolve({ results: [{ path: "/related.md" }] })
  await flush()
  expect(paths()[0]).toContain("related.md")
})

test("folder content search requests only scoped Full-text and excludes case siblings", async () => {
  await mount("Docs", ["/Docs/sub/one.md", "/docs/two.md", "/Docs-old/three.md"])
  expect(callOp.mock.calls.map(c => c[1])).toEqual(["fts"])
  expect(callOp.mock.calls[0][2]).toEqual({ pattern: '"profile" AND "card"', path: "Docs/" })
  expect(paths()).toHaveLength(1)
  expect(paths()[0]).toContain("one.md")
})

test("keeps usable keyword matches if Hybrid fails and offers a retry", async () => {
  const ranked = await mount()
  ranked.reject(new Error("Search unavailable"))
  await flush()
  expect(paths()[0]).toContain("one.md")
  expect(document.body.textContent).toContain("Hybrid failed. Retry")
})

test("switching modes cancels the old request and ignores its late response", async () => {
  const ranked = await mount()
  const signal = callOp.mock.calls.find(c => c[1] === "search")![4].signal
  const fulltext = Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Full-text")!
  await act(async () => fulltext.click())
  expect(signal.aborted).toBe(true)
  ranked.resolve({ results: [{ path: "/late.md" }] })
  await flush()
  expect(paths()[0]).toContain("one.md")
  expect(document.body.textContent).not.toContain("late.md")
})
