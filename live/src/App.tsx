import { Suspense, lazy, useEffect, useRef } from "react"
import { BrowserRouter, Routes, Route, Navigate, Outlet, useLocation, useMatch, useNavigate, useParams } from "react-router"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Toaster } from "@/components/ui/toaster"
import { ThemeProvider } from "@/contexts/theme"
import { AuthProvider, useAuth } from "@/contexts/auth"
import { BrowserProvider, useBrowser } from "@/contexts/browser"
import { Shell } from "@/components/layout/Shell"
import { ErrorBoundary } from "@/components/ErrorBoundary"
import { AcceptInvitePage } from "@/pages/AcceptInvite"
import { ApiKeysPage } from "@/pages/ApiKeys"
import { CredentialsPage } from "@/pages/Credentials"
import { OidcCallbackPage } from "@/pages/OidcCallback"
import { FileBrowserPage } from "@/pages/FileBrowser"
import { FileDetailPage } from "@/pages/FileDetail"
import { PresentPage } from "@/pages/PresentPage"
import { MembersPage } from "@/pages/Members"
import { SharedLinksPage } from "@/pages/SharedLinks"
import { WebhooksPage } from "@/pages/Webhooks"
import { Spinner } from "@/components/ui/spinner"
import { DriveScope, DriveScopeGate } from "@/components/DriveScope"
import { PresenceConnection } from "@/components/presence/PresenceConnection"
import { StarNudge } from "@/components/StarNudge"

// The SQL page embeds a Monaco editor; keep it out of the entry bundle.
const SqlPage = lazy(() => import("@/pages/SqlPage").then((m) => ({ default: m.SqlPage })))

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
    },
  },
})

/**
 * Layout that hoists AuthProvider + BrowserProvider above the authenticated
 * routes so providers stay mounted across in-app navigation. Drive routes
 * sync their org and drive into the providers through <DriveScope/>.
 */
function AuthenticatedLayout() {
  // The sticky star toast would sit on top of a presented page.
  const presenting = useMatch("/page/*")
  return (
    <AuthProvider>
      <BrowserProvider>
        <QueryParamHandler />
        <PresenceConnection />
        {!presenting && <StarNudge />}
        <Outlet />
      </BrowserProvider>
    </AuthProvider>
  )
}

/**
 * Consumes ?orgId=...&driveId=... on any authenticated route by navigating to
 * the matching path-based URL and stripping the query string. Lets agent-generated
 * "open here" links work without recipients having to manually construct a path.
 */
function QueryParamHandler() {
  const navigate = useNavigate()
  const location = useLocation()

  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const orgId = params.get("orgId")
    const driveId = params.get("driveId")
    if (!orgId) return

    const target = driveId
      ? `/file/~/${orgId}/${driveId}/`
      : `/orgs/${orgId}/files/`

    if (location.pathname === target || location.pathname.startsWith(target)) {
      navigate(location.pathname, { replace: true })
    } else {
      navigate(target, { replace: true })
    }
  }, [location.pathname, location.search, navigate])

  return null
}

/**
 * Syncs URL params (orgId, driveId, splat path) into the hoisted Auth + Browser
 * providers via post-mount setters. Mount inside any route that has these params.
 */
function RouteParamsSync({ syncFile = true, syncDrive = true }: { syncFile?: boolean; syncDrive?: boolean } = {}) {
  const params = useParams()
  const { setOrgId, setDriveId, orgId, driveId } = useAuth()
  const { setSelectedFile } = useBrowser()

  const paramOrgId = params.orgId
  const paramDriveId = params.driveId
  const paramFile = params["*"] ?? null

  // URL -> context is one-way and must fire only when the URL changes. The
  // router applies navigations inside a transition, so an in-app org or drive
  // switch commits its context update first, while this route (and its stale
  // params) is still mounted. With `orgId`/`driveId` in the deps that commit
  // re-ran the sync and the old URL overwrote the switch, which is why a
  // switch from a file view used to need two clicks. Read the current context
  // through a ref instead so only a param change triggers a sync.
  const ctxRef = useRef({ orgId, driveId })
  useEffect(() => {
    ctxRef.current = { orgId, driveId }
  })

  useEffect(() => {
    if (paramOrgId && paramOrgId !== ctxRef.current.orgId) {
      setOrgId(paramOrgId)
    }
  }, [paramOrgId, setOrgId])

  useEffect(() => {
    if (!syncDrive) return
    if (paramDriveId && paramDriveId !== ctxRef.current.driveId) {
      setDriveId(paramDriveId)
    }
  }, [paramDriveId, syncDrive, setDriveId])

  useEffect(() => {
    if (!syncFile) return
    setSelectedFile(paramFile && paramFile.length > 0 ? paramFile : null)
  }, [paramFile, syncFile, setSelectedFile])

  return null
}

// Each drive route below is mounted at both address forms, `/<view>/~/<org
// id>/<drive id>` and `/<view>/<org name>/<drive name>`, with the same element,
// so DriveScope can move an address to the name form without a remount.

function FileRoute() {
  return (
    <DriveScope view="file">
      <Shell>
        <DriveScopeGate>
          <FileBrowserPage />
        </DriveScopeGate>
      </Shell>
    </DriveScope>
  )
}

function DetailRoute() {
  return (
    <DriveScope view="detail">
      <Shell>
        <DriveScopeGate>
          <FileDetailPage />
        </DriveScopeGate>
      </Shell>
    </DriveScope>
  )
}

function PresentRoute() {
  return (
    <DriveScope view="page">
      <DriveScopeGate>
        <PresentPage />
      </DriveScopeGate>
    </DriveScope>
  )
}

function SqlRoute() {
  return (
    <DriveScope view="sql">
      <Shell>
        <DriveScopeGate>
          <Suspense fallback={<div className="flex h-full items-center justify-center"><Spinner /></div>}>
            <SqlPage />
          </Suspense>
        </DriveScopeGate>
      </Shell>
    </DriveScope>
  )
}

/**
 * The Members page reads its drive from the URL and leaves the active drive
 * alone: an org admin can manage a drive they are not on, which must not
 * become the drive the file views browse.
 */
function MembersRoute() {
  return (
    <DriveScope view="members" syncFile={false} syncDrive={false}>
      <Shell>
        <DriveScopeGate>
          <MembersPage />
        </DriveScopeGate>
      </Shell>
    </DriveScope>
  )
}

/**
 * Shared links span every drive of the org; the drive in the URL keeps the
 * active drive (the server checks membership on it) and nothing else.
 */
function SharedLinksRoute() {
  return (
    <DriveScope view="shares" syncFile={false}>
      <Shell>
        <DriveScopeGate>
          <SharedLinksPage />
        </DriveScopeGate>
      </Shell>
    </DriveScope>
  )
}

/** Like Members: the drive comes from the URL and the active drive stays put. */
function WebhooksRoute() {
  return (
    <DriveScope view="webhooks" syncFile={false} syncDrive={false}>
      <Shell>
        <DriveScopeGate>
          <WebhooksPage />
        </DriveScopeGate>
      </Shell>
    </DriveScope>
  )
}

function ApiKeysRoute() {
  const { user } = useAuth()
  // An org-scoped key (a swarm handoff) gets 403 on /auth/keys: open its org instead.
  if (user?.scopedOrgId) return <Navigate to={`/orgs/${encodeURIComponent(user.scopedOrgId)}/files`} replace />
  return <Shell>{user && <ApiKeysPage />}</Shell>
}

function FilesRoute() {
  return (
    <Shell>
      <FileBrowserPage />
    </Shell>
  )
}

/** Resolves /orgs/:orgId/files/* to /file/~/:orgId/:driveId/* using default drive */
function OrgFileRedirect() {
  return (
    <>
      <RouteParamsSync syncFile={false} />
      <OrgFileRedirectInner />
    </>
  )
}

function OrgFileRedirectInner() {
  const params = useParams()
  const { driveId, isLoading } = useAuth()
  const orgId = params.orgId!
  const filePath = params["*"] ?? ""

  if (isLoading || !driveId) {
    return (
      <div className="flex h-screen items-center justify-center">
        <Spinner />
      </div>
    )
  }

  return <Navigate to={`/file/~/${orgId}/${driveId}/${filePath}`} replace />
}

export default function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <ThemeProvider>
            <BrowserRouter>
              <Routes>
                <Route path="/credentials" element={<CredentialsPage />} />
                <Route path="/auth/callback" element={<OidcCallbackPage />} />
                {/* /invite#<token> is the current link; /invite/:token is kept for links issued before it. */}
                <Route path="/invite" element={<AcceptInvitePage />} />
                <Route path="/invite/:token" element={<AcceptInvitePage />} />
                <Route element={<AuthenticatedLayout />}>
                  <Route path="/orgs/:orgId/files/*" element={<OrgFileRedirect />} />
                  <Route path="/file/~/:orgId/:driveId/*" element={<FileRoute />} />
                  <Route path="/file/:orgName/:driveName/*" element={<FileRoute />} />
                  <Route path="/detail/~/:orgId/:driveId/*" element={<DetailRoute />} />
                  <Route path="/detail/:orgName/:driveName/*" element={<DetailRoute />} />
                  <Route path="/page/~/:orgId/:driveId/*" element={<PresentRoute />} />
                  <Route path="/page/:orgName/:driveName/*" element={<PresentRoute />} />
                  <Route path="/sql/~/:orgId/:driveId" element={<SqlRoute />} />
                  <Route path="/sql/:orgName/:driveName" element={<SqlRoute />} />
                  <Route path="/members/~/:orgId/:driveId" element={<MembersRoute />} />
                  <Route path="/members/:orgName/:driveName" element={<MembersRoute />} />
                  <Route path="/shares/~/:orgId/:driveId" element={<SharedLinksRoute />} />
                  <Route path="/shares/:orgName/:driveName" element={<SharedLinksRoute />} />
                  <Route path="/webhooks/~/:orgId/:driveId" element={<WebhooksRoute />} />
                  <Route path="/webhooks/:orgName/:driveName" element={<WebhooksRoute />} />
                  <Route path="/keys" element={<ApiKeysRoute />} />
                  <Route path="/files" element={<FilesRoute />} />
                  <Route path="*" element={<Navigate to="/files" replace />} />
                </Route>
              </Routes>
            </BrowserRouter>
            <Toaster />
          </ThemeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  )
}
