import { createContext, useContext, useEffect, useMemo, useRef, useState, useCallback, type ReactNode } from "react"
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
import { fetchOidcConfig, oidcEndpointFor, refreshOidcCredential, startOidcLogin } from "@/lib/oidc"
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

  // Bumped when an OIDC access token is refreshed, so the client is rebuilt.
  const [tokenVersion, setTokenVersion] = useState(0)
  const credential = useMemo(() => {
    if (!credentialId) return null
    return getActiveCredential()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credentialId, tokenVersion])

  // SPIKE (auth-server): no credential. If the server this link points at
  // trusts an auth server, go there (a signed-in browser comes straight back,
  // no screen). Only a server without one falls back to the key form.
  useEffect(() => {
    if (credential) return
    let cancelled = false
    const toKeyForm = () => {
      if (!cancelled) navigate(credentialsRedirect(window.location), { replace: true })
    }
    const endpoint = oidcEndpointFor(window.location.search)
    if (!endpoint) {
      toKeyForm()
      return
    }
    void fetchOidcConfig(endpoint).then((config) => {
      if (cancelled) return
      if (!config) return toKeyForm()
      startOidcLogin(endpoint, config, window.location.pathname + window.location.search).catch(toKeyForm)
    })
    return () => {
      cancelled = true
    }
  }, [credential, navigate])

  // Refresh the access token one minute before it expires.
  useEffect(() => {
    if (!credential?.oidc) return
    const wait = Math.max(credential.oidc.expiresAt - Date.now() - 60_000, 0)
    const timer = setTimeout(() => {
      void refreshOidcCredential(credential).then((fresh) => {
        if (fresh) setTokenVersion((v) => v + 1)
      })
    }, wait)
    return () => clearTimeout(timer)
  }, [credential])

  const client = useMemo(() => {
    if (!credential) return null
    return new AgentFsClient({ endpoint: credential.endpoint, apiKey: credential.apiKey })
  }, [credential])

  const { data: user, error: meError, isLoading: meLoading } = useQuery({
    queryKey: ["me", credential?.id, tokenVersion],
    queryFn: () => client!.getMe(),
    enabled: !!client,
    retry: false,
  })

  // An org-scoped key gets 403 on the org list; it can read its one org.
  const scopedOrgId = user?.scopedOrgId ?? null
  const { data: orgsData, isError: orgsError } = useQuery({
    queryKey: ["orgs", credential?.id, scopedOrgId],
    queryFn: async () => (scopedOrgId ? { orgs: [await client!.getOrg(scopedOrgId)] } : client!.getOrgs()),
    enabled: !!client && !!user,
  })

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

  const oidcRecovery = useRef(false)
  useEffect(() => {
    if (!meError) return
    // An OIDC credential that stopped working: refresh once, else sign in again.
    if (credential?.oidc && !oidcRecovery.current) {
      oidcRecovery.current = true
      const { endpoint, oidc } = credential
      void refreshOidcCredential(credential).then((fresh) => {
        if (fresh) {
          setTokenVersion((v) => v + 1)
          return
        }
        startOidcLogin(endpoint, oidc, window.location.pathname + window.location.search).catch(() =>
          navigate(credentialsRedirect(window.location), { replace: true })
        )
      })
      return
    }
    navigate(credentialsRedirect(window.location), { replace: true })
  }, [meError, navigate, credential])

  if (!credential || !client) return null

  return (
    <AuthContext.Provider
      value={{
        credential,
        client,
        user,
        orgs,
        orgsLoaded: orgsData !== undefined,
        orgsFailed: orgsError && orgsData === undefined,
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
