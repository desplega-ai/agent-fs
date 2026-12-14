import { useQuery } from "@tanstack/react-query"
import { useAuth } from "@/contexts/auth"
import type { SearchResult } from "@/api/types"

export function useHybridSearch(query: string, ready: boolean) {
  const { client, orgId, driveId } = useAuth()

  return useQuery({
    queryKey: ["hybrid-search", orgId, driveId, query],
    queryFn: ({ signal }) => client.callOp<SearchResult>(orgId!, "search", { query }, driveId, { signal }),
    retry: false,
    enabled: ready && !!query && !!orgId && !!driveId,
  })
}
