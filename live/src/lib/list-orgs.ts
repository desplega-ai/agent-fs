import type { AgentFsClient, ApiError } from "@/api/client"
import type { MeResponse, Org } from "@/api/types"

/** The caller's orgs; for an org-scoped key, refused the list with 403, its one org. */
export async function listOrgs(
  client: Pick<AgentFsClient, "getOrgs" | "getOrg">,
  me: () => Promise<MeResponse>,
): Promise<{ orgs: Org[] }> {
  try {
    return await client.getOrgs()
  } catch (error) {
    const scopedOrgId = (error as Partial<ApiError>).status === 403 ? (await me()).scopedOrgId : null
    if (!scopedOrgId) throw error
    return { orgs: [await client.getOrg(scopedOrgId)] }
  }
}
