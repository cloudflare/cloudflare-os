import { useEffect } from 'react'

// Whatever holds work the user has not sent yet, which only this page has: one each.
const holders = new Set<symbol>()
const listeners = new Set<() => void>()

/**
 * Work on this page that would be lost if it went, such as a draft that has not been sent: for
 * what would otherwise reload it, to wait until there is none (`onceNoUnsentWork`).
 */
export const unsentWork = {
  /** Holds the page's work as unsent until the returned function lets go of it. */
  hold: () => {
    const holder = Symbol('unsent work')
    holders.add(holder)
    for (const listener of listeners) listener()
    return () => {
      if (!holders.delete(holder)) return
      for (const listener of listeners) listener()
    }
  },
  has: () => holders.size > 0,
  subscribe: (listener: () => void) => {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  },
}

/** Holds the page's work as unsent while `unsent` says there is some, and no longer than the component is there. */
export const useUnsentWork = (unsent: boolean) => {
  useEffect(() => (unsent ? unsentWork.hold() : undefined), [unsent])
}

/**
 * Calls `run` once there is no unsent work, at once where there is none. The returned function
 * calls it off, if it has not been called yet.
 */
export const onceNoUnsentWork = (run: () => void) => {
  if (!unsentWork.has()) {
    run()
    return () => {}
  }
  const stop = unsentWork.subscribe(() => {
    if (unsentWork.has()) return
    stop()
    run()
  })
  return stop
}
