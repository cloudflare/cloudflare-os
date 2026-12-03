import { useEffect, useState } from 'react'
import { RpcTarget } from 'capnweb'
import type { ConnectedAccountsSubscriber } from '@gadgets/workshop-shared/api'
import type { AccountDescription, SupportedResource, VendorDescription } from '@gadgets/workshop-shared/gatekeeper'
import { useApi } from '@/rpc/ApiContext'

export type ExpiredAccount = {
  id: number
  vendorId: string
  vendorName: string
  accountName?: string
}

class ExpiredAccountsSubscriber extends RpcTarget implements ConnectedAccountsSubscriber {
  constructor(
    private readonly onAdd: (account: ExpiredAccount) => void,
    private readonly onRemove: (id: number) => void,
    private readonly onReady: () => void,
  ) {
    super()
  }

  add(
    id: number,
    description: AccountDescription,
    vendor: VendorDescription,
    _supportedResources: SupportedResource[],
    _credentialsValid: boolean,
    vendorId: string,
  ): void {
    this.onAdd({
      id,
      vendorId,
      vendorName: vendor.displayName || vendorId,
      accountName: description.displayName ?? description.uniqueName,
    })
  }

  remove(id: number): void {
    this.onRemove(id)
  }

  ready(): void {
    this.onReady()
  }
}

export const formatExpiredAccountNames = (accounts: ExpiredAccount[]): string => {
  const maxShown = 3
  const names = accounts.slice(0, maxShown).map((a) => a.vendorName)
  const extra = accounts.length - names.length
  return extra > 0 ? `${names.join(', ')} +${extra} more` : names.join(', ')
}

/**
 * Tracks expired connected accounts via `subscribeConnectedAccounts(..., { expiredOnly: true })`
 * (zero gatekeeper RPCs for healthy accounts). Accounts already expired before `ready()` feed the
 * sidebar indicator quietly; only accounts that transition to expired *after* `ready()` surface
 * as `liveExpired` for the top-center island notice.
 */
export const useExpiredAccounts = () => {
  const { api } = useApi()
  const [expired, setExpired] = useState<ExpiredAccount[]>([])
  const [liveExpired, setLiveExpired] = useState<ExpiredAccount | undefined>()

  useEffect(() => {
    let cancelled = false
    let ready = false
    const byId = new Map<number, ExpiredAccount>()
    const knownExpired = new Set<number>()

    const sync = () => {
      if (!cancelled) setExpired([...byId.values()])
    }

    const subscriber = new ExpiredAccountsSubscriber(
      (account) => {
        if (cancelled) return
        byId.set(account.id, account)
        sync()
        if (knownExpired.has(account.id)) return
        knownExpired.add(account.id)
        if (ready) setLiveExpired(account)
      },
      (id) => {
        byId.delete(id)
        knownExpired.delete(id)
        sync()
        if (!cancelled) setLiveExpired((cur) => (cur?.id === id ? undefined : cur))
      },
      () => {
        ready = true
      },
    )

    const subscription = api.subscribeConnectedAccounts(subscriber, { expiredOnly: true })
    subscription.catch(() => {})

    return () => {
      cancelled = true
      subscription[Symbol.dispose]()
    }
  }, [api])

  const dismissLiveExpired = (id: number) => {
    setLiveExpired((cur) => (cur?.id === id ? undefined : cur))
  }

  return { expired, liveExpired, dismissLiveExpired }
}
