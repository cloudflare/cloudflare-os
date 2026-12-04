import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConnectFlowStart } from '@gadgets/workshop-shared/api'
import type { AccountsSnapshot } from './useConnections'

export type ExpiredAccount = {
  id: number
  vendorId: string
  vendorName: string
  accountName?: string
}

export const formatExpiredAccountNames = (accounts: ExpiredAccount[]): string => {
  const maxShown = 3
  const names = accounts.slice(0, maxShown).map((a) => a.vendorName)
  const extra = accounts.length - names.length
  return extra > 0 ? `${names.join(', ')} +${extra} more` : names.join(', ')
}

/**
 * Derives expired accounts and live healthy → expired transitions from `useConnections()`'s
 * existing account snapshot (no second RPC subscription). Each new subscription `generation`
 * establishes a quiet baseline (including when empty) so initial loads and API replacements never
 * fire stale or spurious notices; transitions to expired within the same generation surface as
 * `liveExpired`.
 */
export const useExpiredAccounts = (snapshot: AccountsSnapshot | undefined) => {
  const expired = useMemo<ExpiredAccount[]>(() => {
    if (!snapshot) return []
    return snapshot.accounts
      .filter((a) => !a.credentialsValid)
      .map((a) => ({
        id: a.id,
        vendorId: a.vendorId,
        vendorName: a.vendor.displayName || a.vendorId,
        accountName: a.description.displayName ?? a.description.uniqueName,
      }))
  }, [snapshot])

  const [liveExpired, setLiveExpired] = useState<ExpiredAccount | undefined>()
  const [reconnected, setReconnected] = useState<ExpiredAccount | undefined>()
  const prevRef = useRef<{ generation: number; expiredIds: Set<number> } | undefined>(undefined)

  useEffect(() => {
    if (!snapshot) return
    const nextIds = new Set(expired.map((a) => a.id))
    const prev = prevRef.current
    prevRef.current = { generation: snapshot.generation, expiredIds: nextIds }

    if (!prev || prev.generation !== snapshot.generation) {
      // Fresh subscription baseline: stay quiet for already-expired accounts, and clear any
      // notice whose account is no longer expired in the replacement snapshot.
      setLiveExpired((cur) => (cur && nextIds.has(cur.id) ? cur : undefined))
      setReconnected(undefined)
      return
    }

    const newlyExpired = expired.find((a) => !prev.expiredIds.has(a.id))
    if (newlyExpired) {
      setLiveExpired(newlyExpired)
      setReconnected((cur) => (cur?.id === newlyExpired.id ? undefined : cur))
      return
    }

    const newlyRecovered = snapshot.accounts.find((a) => a.credentialsValid && prev.expiredIds.has(a.id))
    if (newlyRecovered) {
      setReconnected({
        id: newlyRecovered.id,
        vendorId: newlyRecovered.vendorId,
        vendorName: newlyRecovered.vendor.displayName || newlyRecovered.vendorId,
        accountName: newlyRecovered.description.displayName ?? newlyRecovered.description.uniqueName,
      })
    }
    setLiveExpired((cur) => (cur && nextIds.has(cur.id) ? cur : undefined))
  }, [snapshot, expired])

  useEffect(() => {
    if (!reconnected) return
    const timer = setTimeout(() => setReconnected(undefined), 2500)
    return () => clearTimeout(timer)
  }, [reconnected])

  const dismissLiveExpired = (id: number) => {
    setLiveExpired((cur) => (cur?.id === id ? undefined : cur))
  }

  const dismissReconnected = () => {
    setReconnected(undefined)
  }

  return { expired, liveExpired, dismissLiveExpired, reconnected, dismissReconnected }
}

/**
 * Runs the direct reconnect flow for an expired connection and catches BOTH RPC rejections and
 * synchronous popup-opening errors (e.g. browser popup blockers), reporting them through
 * `onError` instead of leaving an unhandled rejection.
 */
export const runExpiredReconnect = (opts: {
  id: number
  name: string
  reconnectAccount: (id: number) => Promise<ConnectFlowStart>
  openWindow: (flow: ConnectFlowStart) => unknown
  onSuccess: (id: number) => void
  onError: (id: number, message: string) => void
}): Promise<void> =>
  Promise.resolve()
    .then(() => opts.reconnectAccount(opts.id))
    .then((flow) => {
      opts.openWindow(flow)
      opts.onSuccess(opts.id)
    })
    .catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      opts.onError(opts.id, `Couldn’t reconnect ${opts.name}: ${detail}`)
    })
