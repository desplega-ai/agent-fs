import { useQuery } from "@tanstack/react-query"
import { useAuth } from "@/contexts/auth"
import type { SearchResult } from "@/api/types"

export function useSemanticSearch(query: string) {
  const { client, orgId, driveId } = useAuth()

  return useQuery({
    queryKey: ["vec-search", orgId, driveId, query],
    queryFn: ({ signal }) => client.callOp<SearchResult>(orgId!, "vec-search", { query }, driveId, { signal }),
    enabled: !!query && !!orgId && !!driveId,
  })
}
