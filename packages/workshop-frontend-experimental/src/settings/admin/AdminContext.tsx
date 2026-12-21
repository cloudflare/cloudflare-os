import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useApi, type ApiSession } from '@/rpc/ApiContext'

/**
 * The deployment's admin capability: the promise of `getAdminApi()`, not what that resolves to,
 * as it is where it is not null. Calls are made on it at once and travel with the call for it,
 * which is how Cap'n Web pipelines them. Someone who is not an admin gets null, and every call on
 * it then fails, which only what is shown to admins makes.
 */
export type AdminCapability = Exclude<ReturnType<ApiSession['api']['getAdminApi']>, PromiseLike<null>>

// Wrapped, as a stub looks callable to whatever might call a function it is given. `live` while
// the connection it was asked for over is up: over a lost one its calls can only fail.
type Held = { admin: AdminCapability; live: boolean }

const AdminContext = createContext<Held | null>(null)

/**
 * Holds the deployment's admin capability for whatever is beneath it while `enabled`, which is
 * for an admin, until it unmounts or the connection is made again, when it is let go of and
 * another is asked for. One for a visit to the settings, so that what an admin does there is one
 * session in the audit log.
 */
export const AdminProvider = ({ enabled, children }: { enabled: boolean; children: ReactNode }) => {
  const { api, reconnecting } = useApi()
  const [held, setHeld] = useState<{ api: object; admin: AdminCapability }>()

  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` asks again.
    if (!enabled || reconnecting) return
    // Disposing the promise disposes what it resolves to.
    const admin = api.getAdminApi() as AdminCapability
    setHeld({ api, admin })
    return () => admin[Symbol.dispose]()
  }, [api, reconnecting, enabled])

  // One asked for over the lost connection is not offered once the new one is up.
  const value = useMemo(() => (enabled && held?.api === api ? { admin: held.admin, live: !reconnecting } : null), [enabled, held, api, reconnecting])
  return <AdminContext value={value}>{children}</AdminContext>
}

/** A capability of its own for what is beneath, such as the gallery's, in place of the server's. */
export const AdminCapabilityProvider = ({ admin, children }: { admin: AdminCapability; children: ReactNode }) => {
  const [held] = useState<Held>(() => ({ admin, live: true }))
  return <AdminContext value={held}>{children}</AdminContext>
}

/** The deployment's admin capability, or null while it is asked for. Only beneath an `AdminProvider`. */
export const useAdmin = (): AdminCapability | null => useContext(AdminContext)?.admin ?? null

/**
 * The capability as what keeps its place across a reconnect holds it: the last there was, which
 * stays in hand between connections so that what was read over it stays up, and whether it is
 * `live`. Nothing is asked of one that is not, as its connection is lost: the next connection's
 * takes its place, and what is shown is read again over that. Null until there has been one.
 * Only beneath an `AdminProvider`.
 */
export const useHeldAdmin = (): Held | null => {
  const now = useContext(AdminContext)
  // Wrapped, as a stub looks callable to whatever might call a function it is given.
  const [last, setLast] = useState<{ admin: AdminCapability }>()
  if (now && last?.admin !== now.admin) setLast({ admin: now.admin })
  const admin = now?.admin ?? last?.admin
  return admin === undefined ? null : { admin, live: now?.live === true }
}
