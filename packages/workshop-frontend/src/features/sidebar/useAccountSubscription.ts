import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'

/**
 * Applies one delivery to the subscription's value, as a React state updater does. The value is
 * undefined until the first snapshot; an incremental update should leave it so.
 */
export type ApplyUpdate<T> = (update: (previous: T | undefined) => T | undefined) => void

/** What an account-level `subscribeTo...()` call returns: the subscription, disposable unresolved. */
type Subscription = ReturnType<RpcStub<AuthenticatedApi>['subscribeToWorkspaces']>

/**
 * Opens one account-level subscription: given the API, a way to apply deliveries, and a callback
 * for when the server releases the subscriber, it subscribes and returns the subscription.
 * Must be stable (a module-level function), since a new one resubscribes.
 */
export type OpenSubscription<T> = (
  api: RpcStub<AuthenticatedApi>,
  apply: ApplyUpdate<T>,
  released: () => void,
) => Subscription

/**
 * Keeps one of the account's live subscriptions (workspaces, outputs, ...) open for as long as
 * the caller is mounted, and returns what it has delivered: undefined until its first snapshot.
 *
 * It resubscribes, for a fresh snapshot, when the API is replaced (a reconnect), when subscribing
 * fails (with backoff), and when the server releases the subscriber (at once if it had delivered,
 * else with backoff). A value is only returned for the API that delivered it: a replaced API may
 * belong to another account (signing in elsewhere in the browser), so its data must not linger.
 */
export const useAccountSubscription = <T>(
  api: RpcStub<AuthenticatedApi>,
  open: OpenSubscription<T>,
  failureLabel: string,
): T | undefined => {
  const [state, setState] = useState<{ api: RpcStub<AuthenticatedApi>; value: T }>()

  useEffect(() => {
    let active = true
    let generation = 0
    let subscription: Subscription | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let retryDelay = 1_000

    const subscribe = () => {
      clearTimeout(retryTimer)
      retryTimer = undefined
      // Bumped before the previous subscription is disposed, so its subscriber's release (which
      // disposing causes) is recognised as stale and doesn't resubscribe again.
      const current = ++generation
      const previous = subscription
      subscription = undefined
      previous?.[Symbol.dispose]()

      let live = false
      let released = false
      let delivered = false
      const isCurrent = () => active && current === generation
      const retryLater = () => {
        retryTimer = setTimeout(subscribe, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 30_000)
      }
      // The server resolves the subscription before delivering its snapshot, and releases the
      // subscriber if that delivery fails, so only a release after a delivery resubscribes at once.
      const onReleased = () => {
        if (!isCurrent()) return
        if (delivered) subscribe()
        else retryLater()
      }
      const next = open(
        api,
        (update) => {
          if (!isCurrent()) return
          // The server sends the snapshot first, so any delivery means one arrived.
          delivered = true
          retryDelay = 1_000
          setState((previous) => {
            const value = update(previous?.api === api ? previous.value : undefined)
            return value === undefined ? previous : { api, value }
          })
        },
        () => {
          released = true
          if (live) onReleased()
        },
      )
      subscription = next
      next.then(
        () => {
          live = true
          if (released) onReleased()
        },
        (cause) => {
          if (!isCurrent()) return
          logRpcFailure(failureLabel, cause)
          retryLater()
        },
      )
    }

    subscribe()
    return () => {
      active = false
      clearTimeout(retryTimer)
      subscription?.[Symbol.dispose]()
    }
  }, [api, open, failureLabel])

  return state?.api === api ? state.value : undefined
}
