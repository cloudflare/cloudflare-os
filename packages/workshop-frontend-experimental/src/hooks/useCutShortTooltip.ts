import { useRef, useState } from 'react'

/** Whether an element shows less than its text: cut at its end (`truncate`), or after its last line (`line-clamp-*`). */
const isCutShort = (element: HTMLElement) => element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight

/**
 * For a `Tooltip` that says in full what may be cut short under it: `text` is the ref of each
 * element that may be, and `tooltip` is the `Tooltip`'s, which then opens only while one of them
 * is. Text shown whole needs nothing saying it again.
 */
export const useCutShortTooltip = () => {
  const texts = useRef(new Set<HTMLElement>())
  const [open, setOpen] = useState(false)
  const text = (element: HTMLElement | null) => {
    if (!element) return undefined
    texts.current.add(element)
    return () => {
      texts.current.delete(element)
    }
  }
  const onOpenChange = (next: boolean) => setOpen(next && [...texts.current].some(isCutShort))
  return { text, tooltip: { open, onOpenChange } }
}
