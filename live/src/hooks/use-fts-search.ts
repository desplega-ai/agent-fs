import { useQuery } from "@tanstack/react-query"
import { useAuth } from "@/contexts/auth"
import type { FtsResult } from "@/api/types"
import { serializeLiteralFtsQuery } from "@/lib/literal-fts"
import { cleanPath } from "@/lib/paths"

export function useFtsSearch(query: string, folder: string, preview: boolean) {
  const { client, orgId, driveId } = useAuth()
  // Hybrid ranks any matching term. Standalone Full-text requires all terms.
  const pattern = serializeLiteralFtsQuery(query, preview ? "OR" : "AND")
  const path = folder ? `${folder}/` : undefined

  return useQuery({
    queryKey: ["fts", orgId, driveId, pattern, path],
    queryFn: async ({ signal }) => {
      const data = await client.callOp<FtsResult>(orgId!, "fts", { pattern, path }, driveId, { signal })
      // Older servers also match folders that differ only by ASCII case.
      if (!path) return data
      return { ...data, matches: data.matches.filter((m) => cleanPath(m.path).startsWith(path)) }
    },
    enabled: !!pattern && !!orgId && !!driveId,
    retry: preview ? false : 1,
  })
}
