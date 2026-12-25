import { expect, test } from "bun:test"
import { QueryClient } from "@tanstack/react-query"
import type { AgentFsClient } from "@/api/client"
import { fileContentQueryOptions } from "@/lib/file-content-cache"

// Lives outside src/lib/ on purpose: the root `bun run test` only has the root install, which has no React Query.

test("a prefetch of a missing file asks once, also when the app's default is to retry", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1 } } })
  let asked = 0
  const missing = async () => { throw new Error("File not found") }
  const client = { callOp: missing, getSignedUrl: () => { asked++; return missing() } } as unknown as AgentFsClient

  await queryClient.prefetchQuery(fileContentQueryOptions(queryClient, client, "org", "drive", "gone.md"))
  expect(asked).toBe(1)
  queryClient.clear()
})
