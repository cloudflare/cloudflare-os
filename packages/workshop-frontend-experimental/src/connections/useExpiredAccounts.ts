import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConnectedAccount } from './connectionList'
import type { AccountsSnapshot } from './useConnections'

export type ExpiredNotice = {
  kind: 'expired' | 'reconnected'
  account: ConnectedAccount
}

/**
 * Derives expired accounts and live expiry / recovery notices from `useConnections()`'s existing
 * account snapshot (no second RPC subscription). Each new subscription `generation` establishes a
 * quiet baseline (including when empty); transitions within the same generation surface as `notice`.
 */
export const useExpiredAccounts = (snapshot: AccountsSnapshot | undefined) => {
  const expired = useMemo<ConnectedAccount[]>(
    () => (snapshot ? snapshot.accounts.filter((a) => !a.credentialsValid) : []),
    [snapshot],
  )

  const [noticeState, setNotice] = useState<{
    kind: ExpiredNotice['kind']
    accountId: number
  }>()
  const prevRef = useRef<{ generation: number; expiredIds: Set<number> } | undefined>(undefined)

  useEffect(() => {
    if (!snapshot) return
    const nextIds = new Set(expired.map((a) => a.id))
    const prev = prevRef.current
    prevRef.current = { generation: snapshot.generation, expiredIds: nextIds }

    if (!prev || prev.generation !== snapshot.generation) {
      // Fresh subscription baseline: stay quiet for already-expired accounts, and clear any
      // notice whose account is no longer expired in the replacement snapshot.
      setNotice((cur) => (cur?.kind === 'expired' && nextIds.has(cur.accountId) ? cur : undefined))
      return
    }

    const newlyExpired = expired.find((a) => !prev.expiredIds.has(a.id))
    if (newlyExpired) {
      setNotice({ kind: 'expired', accountId: newlyExpired.id })
      return
    }

    const newlyRecovered = snapshot.accounts.find((a) => a.credentialsValid && prev.expiredIds.has(a.id))
    if (newlyRecovered) {
      // Don't clobber an active expired notice for a different account.
      setNotice((cur) =>
        cur?.kind === 'expired' && cur.accountId !== newlyRecovered.id && nextIds.has(cur.accountId)
          ? cur
          : { kind: 'reconnected', accountId: newlyRecovered.id },
      )
      return
    }

    setNotice((cur) => (cur?.kind === 'expired' && !nextIds.has(cur.accountId) ? undefined : cur))
  }, [snapshot, expired])

  useEffect(() => {
    if (noticeState?.kind !== 'reconnected') return
    const timer = setTimeout(() => setNotice(undefined), 2500)
    return () => clearTimeout(timer)
  }, [noticeState])

  const dismissNotice = () => setNotice(undefined)

  // Account details belong to the subscription, not the notice's transition state.
  const account = snapshot?.accounts.find((a) => a.id === noticeState?.accountId)
  const notice: ExpiredNotice | undefined = noticeState && account
    ? { kind: noticeState.kind, account }
    : undefined
  return { expired, notice, dismissNotice }
}
