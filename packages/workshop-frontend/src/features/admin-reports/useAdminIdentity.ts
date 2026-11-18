import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { AdminApi, NamedUser } from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'

/**
 * The signed-in admin as feedback reports name them: the id a report they hold carries as its
 * assignee's. Read for each `admin` stub, and again with each change of `reloads` (a press of
 * Refresh or Retry) until it answers; undefined until then, so that whoever uses it shows nothing
 * that depends on which reports are the admin's own.
 */
export const useAdminIdentity = (admin: RpcStub<AdminApi>, reloads: number): NamedUser | undefined => {
  // Kept with the stub it was read of: what an earlier stub answered is not known of the next one.
  const [known, setKnown] = useState<{ admin: RpcStub<AdminApi>; me: NamedUser }>()
  const me = known?.admin === admin ? known.me : undefined
  const knowsMe = me !== undefined

  useEffect(() => {
    if (knowsMe) return
    let current = true
    admin.whoami().then(
      (answer) => { if (current) setKnown({ admin, me: answer }) },
      (err: unknown) => { if (current) logRpcFailure('Failed to read who the admin is:', err) },
    )
    return () => { current = false }
  }, [admin, reloads, knowsMe])

  return me
}
