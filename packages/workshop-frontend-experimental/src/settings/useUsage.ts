import { useEffect, useState } from 'react'
import type { CloudflareAccountOption, CloudflareUsageInfo } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'
import { messageOf } from './useAttempt'

export type UsageState =
  | { status: 'loading' }
  | {
      status: 'ready'
      usage: CloudflareUsageInfo
      /** The accounts there are to bill, once read, where one has to be chosen. */
      accounts?: CloudflareAccountOption[]
    }
  | { status: 'failed'; message: string; retry: () => void }

// Everything that shows the usage, each told to read it again.
const readers = new Set<() => void>()

/**
 * Says that the usage, or what pays for it, was changed here, as by choosing the account to bill,
 * so that everything showing it reads it again, wherever it was changed: the settings, search,
 * the out-of-credits dialog and the billing account prompt each read their own.
 */
export const usageChanged = () => {
  for (const read of readers) read()
}

/**
 * What the user has used of their allowance, and the Cloudflare account that pays for the rest.
 * Read again when the window is come back to, as connecting an account and adding credits both
 * happen in another, and whenever `refresh` is called, here or by anything else that shows it
 * (`usageChanged`). Nothing is read while it is not `enabled`, and what was read is read again
 * each time it becomes so.
 */
export const useUsage = (enabled = true) => {
  const { api, reconnecting } = useApi()
  const [state, setState] = useState<UsageState>({ status: 'loading' })
  const [reads, setReads] = useState(0)

  useEffect(() => {
    if (!enabled) return
    const read = () => setReads((count) => count + 1)
    readers.add(read)
    window.addEventListener('focus', read)
    return () => {
      readers.delete(read)
      window.removeEventListener('focus', read)
    }
  }, [enabled])

  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` loads it.
    if (reconnecting || !enabled) return
    let cancelled = false
    const read = async (): Promise<UsageState> => {
      const usage = await api.getCloudflareUsage()
      const choosing = usage.connected && usage.needsAccountSelection
      return { status: 'ready', usage, accounts: choosing ? await api.listCloudflareAccounts() : undefined }
    }
    read().then(
      (next) => {
        if (!cancelled) setState(next)
      },
      (error) => {
        if (cancelled) return
        // What was shown stays up when it could not be read again.
        setState((current) => (current.status === 'ready' ? current : { status: 'failed', message: messageOf(error), retry: () => setReads((count) => count + 1) }))
      },
    )
    return () => {
      cancelled = true
    }
  }, [api, reconnecting, reads, enabled])

  return { state, refresh: usageChanged }
}
