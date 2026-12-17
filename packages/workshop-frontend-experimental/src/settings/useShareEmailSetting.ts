import { useEffect, useState } from 'react'
import { Mail01Icon } from '@/components/icons'
import { useApi, type ApiSession } from '@/rpc/ApiContext'
import type { ToggleSetting } from './settingDefinition'

// Kept with the connection it was read over: a new one, even as the same user, may find it changed
// elsewhere meanwhile, and may be another account's. Held in an object, as state must not be a stub.
type Read = { api: ApiSession['api']; checked: boolean | null }

// Each reader's way to hear a change made by another (the Settings page and search each read it),
// so that neither shows what the other changed.
const listeners = new Set<(read: Read) => void>()

/**
 * Whether the user is emailed when something is shared with them, kept with the account. None
 * where the deployment sends no share emails, or until it has been read over the current
 * connection. Nothing is read while it is not `enabled`, and it is read again each time it
 * becomes so.
 */
export const useShareEmailSetting = (enabled = true): ToggleSetting | undefined => {
  const { api, reconnecting } = useApi()
  const [read, setRead] = useState<Read>()

  useEffect(() => {
    listeners.add(setRead)
    return () => {
      listeners.delete(setRead)
    }
  }, [])

  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` reads it.
    if (reconnecting || !enabled) return
    let cancelled = false
    api.getShareEmailsEnabled().then(
      (checked) => {
        if (!cancelled) setRead({ api, checked })
      },
      // What was read stays; with nothing read, there is nothing to offer.
      () => {},
    )
    return () => {
      cancelled = true
    }
  }, [api, reconnecting, enabled])

  // While reconnecting, `api` is still the lost connection's, over which nothing is changed.
  const checked = read?.api === api ? read.checked : null
  if (checked === null) return undefined
  return {
    kind: 'toggle',
    section: 'notifications',
    title: 'Emails about shares',
    description: 'Get an email when someone shares a workspace or gadget with you.',
    keywords: ['mail', 'shared', 'invite', 'notifications'],
    icon: Mail01Icon,
    remote: true,
    checked,
    set: async (next) => {
      await api.setShareEmailsEnabled(next)
      for (const listener of listeners) listener({ api, checked: next })
    },
  }
}
