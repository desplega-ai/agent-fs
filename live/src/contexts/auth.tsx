import { createContext, useContext, useEffect, useMemo, useState, useCallback, type ReactNode } from "react"
import { useNavigate } from "react-router"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { AgentFsClient } from "@/api/client"
import type { MeResponse, Drive, Org } from "@/api/types"
import {
  getActiveCredential,
  setActiveCredential as setStoredActive,
  type Credential,
} from "@/stores/credentials"
import { treeExpansionStore } from "@/stores/tree-expansion"
import { credentialsRedirect } from "@/lib/key-handoff"
import { listOrgs } from "@/lib/list-orgs"
import { drivePathFor, isAdminView, namesFor, withManaged, type DriveLists, type DriveView } from "@/lib/drive-route"

interface AuthContextValue {
  credential: Credential
  client: AgentFsClient
  user: MeResponse | undefined
  orgs: Org[]
  /** The org list has answered (`orgs` is complete). */
  orgsLoaded: boolean
  /** The org list failed to load. */
  orgsFailed: boolean
  orgId: string | null
  orgName: string | null
  setOrgId: (id: string) => void
  drives: Drive[]
  driveId: string
  driveName: string | null
  setDriveId: (id: string) => void
  /**
   * The app address of `view` for a drive, by org and drive name when those
   * are known and name no other drive the viewer can reach, by ID otherwise.
   */
  drivePath: (view: DriveView, orgId: string, driveId: string, path?: string) => string
  switchAccount: (id: string) => void
  isLoading: boolean
  error: string | null
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [credentialId, setCredentialId] = useState(() => getActiveCredential()?.id)
  const [activeOrgId, setActiveOrgId] = useState<string | null>(
    () => localStorage.getItem("agent-fs-active-org")
  )
  const [activeDriveId, setActiveDriveId] = useState<string | null>(
    () => localStorage.getItem("agent-fs-active-drive")
  )

  const credential = useMemo(() => {
    if (!credentialId) return null
    return getActiveCredential()
  }, [credentialId])

  useEffect(() => {
    if (!credential) {
      navigate(credentialsRedirect(window.location), { replace: true })
    }
  }, [credential, navigate])

  const client = useMemo(() => {
    if (!credential) return null
    return new AgentFsClient({ endpoint: credential.endpoint, apiKey: credential.apiKey })
  }, [credential])

  const { data: user, error: meError, isLoading: meLoading } = useQuery({
    queryKey: ["me", credential?.id],
    queryFn: () => client!.getMe(),
    enabled: !!client,
    retry: false,
  })

  const scopedOrgId = user?.scopedOrgId ?? null
  // Asked alongside `me`, so a page opened by name resolves its drive one round
  // trip sooner, and used once `me` has answered: the key's scope and the user's
  // default org decide what a list means.
  const { data: orgsList, isError: orgsError } = useQuery({
    queryKey: ["orgs", credential?.id],
    queryFn: () => listOrgs(client!, () => queryClient.ensureQueryData({ queryKey: ["me", credential?.id], queryFn: () => client!.getMe() })),
    enabled: !!client,
  })

  const orgsData = user && orgsList
  const orgs = orgsData?.orgs ?? []
  const orgId = scopedOrgId ?? activeOrgId ?? user?.defaultOrgId ?? null
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? null

  const { data: drivesData } = useQuery({
    queryKey: ["drives", orgId],
    queryFn: () => client!.getDrives(orgId!),
    enabled: !!client && !!orgId,
  })

  const drives = drivesData?.drives ?? []
  const isDefaultOrg = orgId === user?.defaultOrgId
  const driveId = activeDriveId ?? (isDefaultOrg ? user?.defaultDriveId : null) ?? drives[0]?.id ?? ""
  const driveName = drives.find((d) => d.id === driveId)?.name ?? null

  const setOrgId = useCallback((id: string) => {
    setActiveOrgId((prev) => {
      if (prev === id) return prev
      localStorage.setItem("agent-fs-active-org", id)
      localStorage.removeItem("agent-fs-active-drive")
      queryClient.invalidateQueries({ queryKey: ["drives"] })
      queryClient.invalidateQueries({ queryKey: ["ls"] })
      queryClient.invalidateQueries({ queryKey: ["comments"] })
      // Tree-expansion paths are scoped to the prior drive — clear them.
      treeExpansionStore.clear()
      // Reset drive when org changes
      setActiveDriveId(null)
      return id
    })
  }, [queryClient])

  const setDriveId = useCallback((id: string) => {
    setActiveDriveId((prev) => {
      if (prev === id) return prev
      localStorage.setItem("agent-fs-active-drive", id)
      queryClient.invalidateQueries({ queryKey: ["ls"] })
      queryClient.invalidateQueries({ queryKey: ["comments"] })
      // Tree-expansion paths are scoped to the prior drive — clear them.
      treeExpansionStore.clear()
      return id
    })
  }, [queryClient])

  // Reads the drive lists already cached; one not loaded yet gives the ID form.
  // Members and webhooks names must also be unique among managed drives, as
  // DriveScope resolves them there.
  const drivePath = useCallback((view: DriveView, linkOrgId: string, linkDriveId: string, path = "") => {
    const lists: DriveLists = (id) => {
      const own = queryClient.getQueryData<{ drives: Drive[] }>(["drives", id])?.drives
      if (!own || !isAdminView(view)) return own
      const managed = queryClient.getQueryData<{ drives: Drive[] }>(["manageable-drives", id])?.drives
      return managed && withManaged(own, managed)
    }
    const ids = { orgId: linkOrgId, driveId: linkDriveId }
    return drivePathFor(view, ids, namesFor(orgs, lists, ids), path)
    // drivesData: recompute once the current org's list lands in the cache.
  }, [orgs, drivesData, queryClient])

  const switchAccount = useCallback((id: string) => {
    setStoredActive(id)
    setCredentialId(id)
    setActiveOrgId(null)
    setActiveDriveId(null)
    localStorage.removeItem("agent-fs-active-org")
    localStorage.removeItem("agent-fs-active-drive")
    treeExpansionStore.clear()
    queryClient.clear()
  }, [queryClient])

  const error = meError
    ? (meError as Error).message || "Failed to authenticate"
    : orgId === null && user
      ? "No org found for this API key"
      : null

  useEffect(() => {
    if (meError) {
      navigate(credentialsRedirect(window.location), { replace: true })
    }
  }, [meError, navigate])

  if (!credential || !client) return null

  return (
    <AuthContext.Provider
      value={{
        credential,
        client,
        user,
        orgs,
        orgsLoaded: orgsData !== undefined,
        orgsFailed: !!user && orgsError && orgsData === undefined,
        orgId,
        orgName,
        setOrgId,
        drives,
        driveId,
        driveName,
        setDriveId,
        drivePath,
        switchAccount,
        isLoading: meLoading,
        error,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error("useAuth must be used within AuthProvider")
  return ctx
}
