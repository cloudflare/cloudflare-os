import { useEffect, useState } from 'react'
import { messageOf } from '../../useAttempt'
import { useAdmin, type AdminCapability } from '../AdminContext'

// What the reads so far came to: the latest answer, for the request it answered, and the last
// value read, which stays shown over a read that failed or is under way.
type Answers<T> = { request?: string; value?: T; failed?: string }

export type UsageRead<T> = {
  /** What was last read, which stays shown while the next read is made. */
  value?: T
  /** A read is under way that will replace what is shown. */
  busy: boolean
  /** Why the latest read failed, once it has. */
  failed?: string
  /** Reads again, as Refresh and Try again do. */
  reload: () => void
}

/**
 * One of the deployment's usage reports, read with the admin capability: again whenever
 * `request` (what `read` depends on, such as its window, written as a string) changes, on
 * `reload`, and over a new connection's capability. What was read stays up meanwhile, and only the
 * latest read is shown, so one that answers late cannot put back what a later one showed. Nothing
 * is read between connections, which could only fail.
 */
export const useUsageRead = <T,>(request: string, read: (admin: AdminCapability) => Promise<T>): UsageRead<T> => {
  const admin = useAdmin()
  const [reloads, setReloads] = useState(0)
  const [answers, setAnswers] = useState<Answers<T>>({})
  const current = JSON.stringify([request, reloads])

  // `read` is made anew each render; `current` says everything it depends on.
  useEffect(() => {
    if (!admin) return
    let live = true
    read(admin).then(
      (value) => {
        if (live) setAnswers({ request: current, value })
      },
      (error) => {
        if (live) setAnswers((before) => ({ request: current, value: before.value, failed: messageOf(error) }))
      },
    )
    return () => {
      live = false
    }
  }, [admin, current])

  const busy = answers.request !== current
  return {
    value: answers.value,
    busy,
    failed: busy ? undefined : answers.failed,
    reload: () => setReloads((count) => count + 1),
  }
}
