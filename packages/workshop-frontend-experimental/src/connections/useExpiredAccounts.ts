import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConnectedAccount } from './connectionList'
import type { AccountsSnapshot } from './useConnections'

export type ExpiredAccount = {
  id: number
  vendorId: string
  vendorName: string
  accountName?: string
}

export type ExpiredNotice = {
  kind: 'expired' | 'reconnected'
  account: ExpiredAccount
}

const toExpiredAccount = (a: ConnectedAccount): ExpiredAccount => ({
  id: a.id,
  vendorId: a.vendorId,
  vendorName: a.vendor.displayName || a.vendorId,
  accountName: a.description.displayName ?? a.description.uniqueName,
})

export const formatExpiredAccountNames = (accounts: ExpiredAccount[]): string => {
  const maxShown = 3
  const names = accounts.slice(0, maxShown).map((a) => a.vendorName)
  const extra = accounts.length - names.length
  return extra > 0 ? `${names.join(', ')} +${extra} more` : names.join(', ')
}

/**
 * Derives expired accounts and live expiry / recovery notices from `useConnections()`'s existing
 * account snapshot (no second RPC subscription). Each new subscription `generation` establishes a
 * quiet baseline (including when empty); transitions within the same generation surface as `notice`.
 */
export const useExpiredAccounts = (snapshot: AccountsSnapshot | undefined) => {
  const expired = useMemo<ExpiredAccount[]>(
    () => (snapshot ? snapshot.accounts.filter((a) => !a.credentialsValid).map(toExpiredAccount) : []),
    [snapshot],
  )

  const [notice, setNotice] = useState<ExpiredNotice | undefined>()
  const prevRef = useRef<{ generation: number; expiredIds: Set<number> } | undefined>(undefined)

  useEffect(() => {
    if (!snapshot) return
    const nextIds = new Set(expired.map((a) => a.id))
    const prev = prevRef.current
    prevRef.current = { generation: snapshot.generation, expiredIds: nextIds }

    if (!prev || prev.generation !== snapshot.generation) {
      // Fresh subscription baseline: stay quiet for already-expired accounts, and clear any
      // notice whose account is no longer expired in the replacement snapshot.
      setNotice((cur) => (cur?.kind === 'expired' && nextIds.has(cur.account.id) ? cur : undefined))
      return
    }

    const newlyExpired = expired.find((a) => !prev.expiredIds.has(a.id))
    if (newlyExpired) {
      setNotice({ kind: 'expired', account: newlyExpired })
      return
    }

    const newlyRecovered = snapshot.accounts.find((a) => a.credentialsValid && prev.expiredIds.has(a.id))
    if (newlyRecovered) {
      setNotice({ kind: 'reconnected', account: toExpiredAccount(newlyRecovered) })
      return
    }

    setNotice((cur) => (cur?.kind === 'expired' && !nextIds.has(cur.account.id) ? undefined : cur))
  }, [snapshot, expired])

  useEffect(() => {
    if (notice?.kind !== 'reconnected') return
    const timer = setTimeout(() => setNotice(undefined), 2500)
    return () => clearTimeout(timer)
  }, [notice])

  const dismissNotice = () => setNotice(undefined)

  return { expired, notice, dismissNotice }
}
