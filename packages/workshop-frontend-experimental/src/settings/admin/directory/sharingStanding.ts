import type { AdminGatekeeperInfo, AdminObserver, AdminObserverRefusalCause } from '@gadgets/workshop-shared/api'

// Why a connection did not let a collaborator in, finishing "<connection>: …".
const CAUSES: Record<AdminObserverRefusalCause, string> = {
  account_gone: 'their account for it is no longer connected',
  account_invalid: 'their account for it could not be used to check them',
  add_observer_threw: 'it did not let them in',
  requirements_denied: 'their account can’t reach something this workspace read through it',
  requirements_check_failed: 'what their account can reach could not be checked',
}

/**
 * How a collaborator stands with the workspace's connections, as its records say: refused when
 * they last tried to open it, or (`gadget`) a gadget of it they were given to use, with each
 * connection that refused and why; verified, when an open of theirs passed; or nothing known,
 * for whom the workspace keeps no record of either (it keeps none where no connection needs an
 * account).
 */
export type SharingStanding =
  | { kind: 'refused'; at: Date; gadget: boolean; connections: { name: string; why: string }[] }
  | { kind: 'verified'; connections: number }
  | { kind: 'unknown' }

/**
 * A collaborator's standing, from the observers the workspace lists and its connections, which
 * name the ones a refusal counts. A connection the list lacks is named as since removed, but
 * only once the list is read: until then (`connections` undefined, as while it is being read
 * or when reading it failed) one is named by what the refusal says of it, its service and its
 * id. A step of a kind this does not know, as a newer backend may send, is said to be unknown
 * rather than guessed.
 */
export const sharingStanding = (profileId: string, observers: AdminObserver[], connections: AdminGatekeeperInfo[] | undefined, vendorName: (vendorId: string) => string): SharingStanding => {
  const observer = observers.find(({ profile }) => profile.id === profileId)
  if (!observer) return { kind: 'unknown' }
  if (observer.lastRefusal) {
    return {
      kind: 'refused',
      at: observer.lastRefusal.at,
      gadget: observer.lastRefusal.gadgetId !== undefined,
      connections: observer.lastRefusal.connections.map(({ gatekeeperId, vendorId, cause }) => {
        const connection = connections?.find(({ id }) => id === gatekeeperId)
        const vendor = vendorId === undefined ? undefined : vendorName(vendorId)
        const title = connection?.resourceTitle
        const name = connection
          ? title && vendor ? `${vendor} (${title})` : title || vendor || 'A connection'
          : connections ? 'A connection since removed' : vendor ? `${vendor} (connection ${gatekeeperId})` : `Connection ${gatekeeperId}`
        return { name, why: Object.hasOwn(CAUSES, cause) ? CAUSES[cause] : 'for a reason this page does not know' }
      }),
    }
  }
  return observer.accountChoices.length > 0 ? { kind: 'verified', connections: observer.accountChoices.length } : { kind: 'unknown' }
}
