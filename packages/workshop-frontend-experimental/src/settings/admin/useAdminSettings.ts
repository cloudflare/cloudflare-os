import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { AdminSettingsView } from '@gadgets/workshop-shared/api'
import { messageOf } from '../useAttempt'
import { useAdmin, type AdminCapability } from './AdminContext'
import { useAdminSummary } from './AdminSummary'

export type AdminSettingsState =
  | { status: 'loading' }
  | { status: 'ready'; view: AdminSettingsView }
  | { status: 'failed'; message: string; retry: () => void }

/**
 * The deployment's settings as an admin reads them (`AdminApi.getSettings()`), read as the part
 * that shows them opens, with the ways to show a change at once and to read them again. Only the
 * latest read is shown, so one that answers late cannot put back what a later one showed. What was
 * read stays up over a lost connection, and is read again over the new one. What is shown is told
 * to the rest of the admin area (`AdminSummary.reading`), which holds a copy of its own: the level
 * admins may look at, set here, is what a workspace opened next goes by. Each read says when it
 * starts, so that one that answers after this is gone, or after a later one, tells nothing older.
 * A change shown here is told by the fields it changed alone (`AdminSummary.changed`): the rest
 * of what this shows may be older than what another part has told since.
 */
export const useAdminSettings = () => {
  const admin = useAdmin()
  const { reading, changed } = useAdminSummary()
  const [state, setState] = useState<AdminSettingsState>({ status: 'loading' })
  const [attempts, setAttempts] = useState(0)
  const reads = useRef(0)
  // The settings as last shown, which a change is shown over.
  const latest = useRef<AdminSettingsView>(undefined)
  const ready = (view: AdminSettingsView, tell = reading('settings')) => {
    latest.current = view
    setState({ status: 'ready', view })
    tell(view)
  }
  const read = useEffectEvent(ready)

  useEffect(() => {
    if (!admin) return
    let cancelled = false
    const asked = ++reads.current
    const tell = reading('settings')
    admin.getSettings().then(
      (view) => {
        if (!cancelled && asked === reads.current) read(view, tell)
      },
      (error) => {
        if (cancelled || asked !== reads.current) return
        // What was shown stays up when it could not be read again.
        setState((current) => current.status === 'ready' ? current : { status: 'failed', message: messageOf(error), retry: () => setAttempts((count) => count + 1) })
      },
    )
    return () => {
      cancelled = true
    }
  }, [admin, attempts, reading])

  /** Reads the settings again, resolving once what was read is shown. Rejects where it could not be read. */
  const reload = async () => {
    if (!admin) return
    const read = ++reads.current
    const tell = reading('settings')
    const view = await admin.getSettings()
    // Told whether or not it is still the latest here: the summary keeps the order of its own.
    if (read === reads.current) ready(view, tell)
    else tell(view)
  }

  /** Shows the settings as they are now known to be, such as written as the server keeps them. */
  const show = (shown: (view: AdminSettingsView) => AdminSettingsView) => {
    const before = latest.current
    if (!before) return
    const view = shown(before)
    latest.current = view
    setState({ status: 'ready', view })
    changed(Object.fromEntries(Object.entries(view).filter(([field, value]) => value !== (before as Record<string, unknown>)[field])))
  }

  /**
   * Shows what a change does at once (`shown`, over what is shown), then makes it. Where it is
   * refused, what the server holds is read again, and the refusal goes on to the caller.
   */
  const change = async (shown: (view: AdminSettingsView) => AdminSettingsView, call: (admin: AdminCapability) => Promise<unknown>) => {
    if (!admin) throw new Error('Not connected yet.')
    show(shown)
    try {
      await call(admin)
    } catch (error) {
      void reload().catch(() => {})
      throw error
    }
  }

  return { admin, state, reload, change, show }
}
