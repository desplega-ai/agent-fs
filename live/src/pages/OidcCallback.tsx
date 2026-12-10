/** SPIKE (auth-server): the redirect target of the swarm's auth server. */
import { useEffect, useRef, useState } from "react"
import { Spinner } from "@/components/ui/spinner"
import { finishOidcLogin } from "@/lib/oidc"

export function OidcCallbackPage() {
  const [error, setError] = useState<string | null>(null)
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return // the code is single use (StrictMode runs effects twice)
    started.current = true
    finishOidcLogin(window.location.search)
      // A full load: the auth provider re-reads the stored credential.
      .then((next) => window.location.replace(next))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Sign-in failed"))
  }, [])

  if (!error) {
    return (
      <div className="flex h-screen items-center justify-center">
        <Spinner />
      </div>
    )
  }
  return (
    <div className="flex h-screen flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-lg font-semibold">Sign-in failed</h1>
      <p className="text-sm text-muted-foreground">{error}</p>
      <a className="text-sm underline" href="/">Try again</a>
    </div>
  )
}
