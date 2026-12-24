import { describe, expect, test } from "bun:test"
import type { MeResponse } from "../../api/types"
import { listOrgs } from "../list-orgs"

const refuse = (status: number) => async () => { throw Object.assign(new Error("refused"), { status }) }
const me = (scopedOrgId: string | null) => async () => ({ userId: "u", email: "u@example.test", scopedOrgId }) as MeResponse
const getOrg = async (id: string) => ({ id, name: `org ${id}` })

describe("listOrgs", () => {
  test("an account key gets the list without waiting for `me`", async () => {
    const orgs = [{ id: "o1", name: "acme" }]
    const never = () => new Promise<MeResponse>(() => {})
    expect(await listOrgs({ getOrgs: async () => ({ orgs }), getOrg }, never)).toEqual({ orgs })
  })

  test("an org-scoped key, refused the list, gets its one org", async () => {
    expect(await listOrgs({ getOrgs: refuse(403), getOrg }, me("o3"))).toEqual({ orgs: [{ id: "o3", name: "org o3" }] })
  })

  test("any other failure stays a failure", async () => {
    await expect(listOrgs({ getOrgs: refuse(403), getOrg }, me(null))).rejects.toThrow("refused")
    await expect(listOrgs({ getOrgs: refuse(500), getOrg }, me("o3"))).rejects.toThrow("refused")
  })
})
