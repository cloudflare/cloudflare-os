import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { Plug } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { Tooltip, useKumoToastManager } from '@cloudflare/kumo'
import { AccountsSubscriberAdapter, type AccountEvent } from '../accountsSubscriber'
import { openConnectWindow } from '../connectHandoff'
import { AuthPopupCancelledError } from '../features/native-app/authPopup'
import { logRpcFailure } from '../rpcErrors'

const ExpiredAccountsContext = createContext<AccountEvent[]>([])

export function useExpiredAccounts(): AccountEvent[] {
  return useContext(ExpiredAccountsContext)
}

export function formatExpiredNames(accounts: AccountEvent[]): string {
  const maxShown = 3
  const names = accounts.slice(0, maxShown).map((a) =>
    a.vendor.displayName || a.description.displayName || a.description.uniqueName || a.vendorId,
  )
  const extra = accounts.length - names.length
  return extra > 0 ? `${names.join(', ')} +${extra} more` : names.join(', ')
}

export function expiredGatekeepersLabel(accounts: AccountEvent[]): string {
  const n = accounts.length
  if (n === 0) return 'Gatekeepers'
  return `Gatekeepers (${n} ${n === 1 ? 'connection needs' : 'connections need'} reconnection)`
}

export function ExpiredGatekeepersTooltip({ accounts }: { accounts: AccountEvent[] }) {
  const n = accounts.length
  return (
    <div className="space-y-0.5">
      <div className="font-medium">
        {n === 1 ? '1 connection needs reconnection' : `${n} connections need reconnection`}
      </div>
      <div className="text-kumo-subtle">{formatExpiredNames(accounts)}</div>
    </div>
  )
}

/**
 * Shared subscription for expired accounts across the authenticated shell:
 * - Feeds `useExpiredAccounts()` for the sidebar and workspace/gadget top bars (1 subscription,
 *   zero gatekeeper RPCs for healthy accounts).
 * - Pops a toast with an in-place Reconnect action when an account transitions from valid to
 *   expired during the current session (ignoring accounts already expired on initial load).
 */
export function ExpiredAccountsProvider({
  authenticatedApi,
  children,
}: {
  authenticatedApi: RpcStub<AuthenticatedApi>
  children: ReactNode
}) {
  const [expiredAccounts, setExpiredAccounts] = useState<AccountEvent[]>([])
  const toasts = useKumoToastManager()
  const toastsRef = useRef(toasts)
  toastsRef.current = toasts

  useEffect(() => {
    let cancelled = false
    let ready = false
    const byId = new Map<number, AccountEvent>()
    const activeToasts = new Map<number, string>()
    const reconnecting = new Set<number>()

    const sync = () => {
      if (!cancelled) setExpiredAccounts(Array.from(byId.values()))
    }

    const startReconnect = async (accountId: number) => {
      if (reconnecting.has(accountId)) return
      reconnecting.add(accountId)
      try {
        const result = await openConnectWindow(
          await authenticatedApi.reconnectAccount(accountId),
          authenticatedApi,
        )
        if (result === 'connected') {
          const toastId = activeToasts.get(accountId)
          if (toastId) {
            activeToasts.delete(accountId)
            toastsRef.current.close(toastId)
          }
        }
      } catch (err) {
        if (err instanceof AuthPopupCancelledError) return
        toastsRef.current.add({
          title: 'Failed to reconnect',
          description: err instanceof Error ? err.message : String(err),
          variant: 'error',
        })
      } finally {
        reconnecting.delete(accountId)
      }
    }

    const subscriber = new AccountsSubscriberAdapter({
      add(event) {
        if (cancelled) return
        const isNew = !byId.has(event.id)
        byId.set(event.id, event)
        if (!ready) return
        sync()
        if (!isNew) return

        const accountLabel = event.description.displayName ?? event.description.uniqueName
        const toastId = toastsRef.current.add({
          title: `${event.vendor.displayName} disconnected`,
          description: accountLabel
            ? `${accountLabel} needs reconnection.`
            : 'This connection needs reconnection.',
          variant: 'warning',
          timeout: 0,
          actions: [
            {
              children: 'Reconnect',
              variant: 'primary',
              onClick: () => {
                void startReconnect(event.id)
              },
            },
          ],
          onClose: () => {
            if (activeToasts.get(event.id) === toastId) activeToasts.delete(event.id)
          },
        })
        activeToasts.set(event.id, toastId)
      },
      remove(id) {
        byId.delete(id)
        if (ready) sync()
        const toastId = activeToasts.get(id)
        if (toastId) {
          activeToasts.delete(id)
          toastsRef.current.close(toastId)
        }
      },
      ready() {
        if (cancelled) return
        ready = true
        // Always publish the initial snapshot on ready() — even when empty — so a replacement
        // subscription clears stale expired accounts from a previous API instance.
        sync()
      },
    })

    const subscription = authenticatedApi.subscribeConnectedAccounts(subscriber, {
      expiredOnly: true,
    })
    subscription.catch((err) => {
      if (!cancelled) logRpcFailure('subscribeConnectedAccounts (expiredOnly)', err)
    })

    return () => {
      cancelled = true
      subscription[Symbol.dispose]()
      for (const toastId of activeToasts.values()) {
        toastsRef.current.close(toastId)
      }
      activeToasts.clear()
    }
  }, [authenticatedApi])

  return (
    <ExpiredAccountsContext.Provider value={expiredAccounts}>
      {children}
    </ExpiredAccountsContext.Provider>
  )
}

/**
 * Top-bar Gatekeepers button for views without a sidebar (workspace editor and gadget view).
 * Renders nothing when all connections are healthy.
 */
export function ExpiredGatekeepersButton() {
  const expiredAccounts = useExpiredAccounts()
  if (expiredAccounts.length === 0) return null

  return (
    <Tooltip content={<ExpiredGatekeepersTooltip accounts={expiredAccounts} />}>
      <Link
        to="/gatekeepers"
        aria-label={expiredGatekeepersLabel(expiredAccounts)}
        className="relative flex h-8 w-8 items-center justify-center rounded-md text-kumo-inactive transition-colors hover:bg-kumo-tint hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
      >
        <Plug size={15} />
        <span
          aria-hidden="true"
          className="absolute right-1 top-1 h-2 w-2 rounded-full bg-kumo-danger ring-2 ring-kumo-base"
        />
      </Link>
    </Tooltip>
  )
}
