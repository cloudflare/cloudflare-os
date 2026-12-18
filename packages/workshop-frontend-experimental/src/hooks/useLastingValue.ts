import { useEffect, useState } from 'react'

/**
 * `value` once it has lasted `delay` milliseconds, and `undefined` until then: for what is only
 * worth saying when it takes a while, so that what is over at once never flashes up. A new value
 * waits afresh, even one that was shown before.
 */
export const useLastingValue = <T>(value: T, delay: number): T | undefined => {
  const [lasted, setLasted] = useState<{ value: T } | undefined>()
  const [waitingFor, setWaitingFor] = useState(value)
  if (!Object.is(waitingFor, value)) {
    setWaitingFor(value)
    setLasted(undefined)
  }
  useEffect(() => {
    const timer = setTimeout(() => setLasted({ value }), delay)
    return () => clearTimeout(timer)
  }, [value, delay])
  return lasted && Object.is(lasted.value, value) ? lasted.value : undefined
}
