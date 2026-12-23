import { useEffect, useRef, useState } from 'react'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import type { AdminCapability } from '../AdminContext'
import { viewFailureOf, type ViewFailure } from './directoryText'

/** A view of a workspace as it is held: the promise of `inspectWorkspace()`, which is a stub of the view already. */
export type WorkspaceView = ReturnType<AdminCapability['inspectWorkspace']>

/** A view of a user's account, held as a workspace's is. */
export type UserView = ReturnType<AdminCapability['inspectUser']>

// What either is let go of and heard to break by.
type Held = Disposable & { onRpcBroken(callback: (error: unknown) => void): void }

/**
 * Opens a view of an account or a workspace and holds it for whatever shows it: the promise
 * `open` gives, never awaited, which the calls on the view are pipelined on, so that the open
 * and the first of them go together. It is let go of as what shows it goes, as the connection is
 * made again and as another is opened in its place (`reopen`), each of which opens anew and is
 * one more record in the audit log. `ended` says why the view no longer answers, where it does
 * not: heard from the view, or told by whoever shows it (`end`) where that knows first, as
 * after restarting what the view is of. `shown` is for the element the view's tabs are in, where
 * focus goes after `reopen`.
 *
 * While `paused`, which is between connections, nothing is opened and there is no view to ask,
 * nor is one said to have ended: what was read stays shown, and the next connection's
 * capability opens it again.
 */
export const useInspection = <View extends Held>(admin: AdminCapability, open: (admin: AdminCapability, id: string, reason: string) => View, id: string, reason: string, paused = false) => {
  const notice = useConnectionNotice()
  const [opens, setOpens] = useState(0)
  // Wrapped, as a stub looks callable to whatever might call a function it is given.
  const [held, setHeld] = useState<{ view: View; ended?: ViewFailure }>()

  useEffect(() => {
    // Over a lost connection it could only fail.
    if (paused) return
    let current = true
    const view = open(admin, id, reason)
    setHeld({ view })
    // A refused open, and a workspace or an account that restarted, end the view: without this
    // each of its reads would only fail in turn. It can be called at once.
    view.onRpcBroken((error) => {
      if (current) setHeld({ view, ended: viewFailureOf(error) })
    })
    return () => {
      current = false
      // Disposing the promise disposes what it resolves to.
      view[Symbol.dispose]()
    }
  }, [admin, open, id, reason, opens, paused])

  // The tabs go as a view ends, and what says it ended goes as another is opened, each of which
  // can leave focus on nothing: the way to open another takes it, and then the tab that shows,
  // unless focus has gone elsewhere.
  const shown = useRef<HTMLDivElement>(null)
  const reopened = useRef(false)
  const view = paused ? undefined : held?.view
  const ended = paused ? undefined : held?.ended
  useEffect(() => {
    const lost = document.activeElement === null || document.activeElement === document.body
    if (ended) {
      if (lost) shown.current?.querySelector<HTMLElement>('button')?.focus()
      return
    }
    if (!reopened.current) return
    reopened.current = false
    if (lost) shown.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus()
  }, [view, ended])

  return {
    view,
    ended,
    shown,
    end: (failure: ViewFailure) => setHeld((current) => current && { ...current, ended: failure }),
    reopen: () => {
      // Nothing is opened over a lost connection: the new one's capability opens it again.
      if (notice?.blocked()) return
      reopened.current = true
      setOpens((count) => count + 1)
    },
  }
}
