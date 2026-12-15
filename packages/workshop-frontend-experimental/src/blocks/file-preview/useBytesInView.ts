import { useEffect, useRef, useState } from 'react'
import { scrollRoot } from './scrollRoot'

/**
 * A file's bytes, read with `load` once the element `ref` is attached to nears the screen, as a
 * tile's thumbnail is (`useFileThumbnail`): a long chat's files are not all fetched for tiles
 * nobody scrolls to. Nothing is read while `wanted` is false or there is no `load`, and nothing
 * is given back for a read that failed, which leaves the tile as it was.
 */
export const useBytesInView = <E extends Element>(wanted: boolean, load: (() => Promise<Uint8Array>) | undefined) => {
  const ref = useRef<E>(null)
  const [bytes, setBytes] = useState<Uint8Array>()
  const loadRef = useRef(load)
  useEffect(() => {
    loadRef.current = load
  })
  const loadable = load !== undefined

  useEffect(() => {
    const element = ref.current
    if (!element || !wanted || !loadable) return
    let cancelled = false
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      Promise.resolve(loadRef.current?.())
        .then((read) => {
          if (!cancelled && read) setBytes(read)
        })
        // Opening the file says what is wrong with it.
        .catch(() => {})
    }, { root: scrollRoot(element), rootMargin: '200px' })
    observer.observe(element)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [wanted, loadable])

  return { ref, bytes }
}
