import { useEffect, useRef, type RefObject } from 'react'

/**
 * Keeps focus on a list a page at a time. Load more is disabled while its page loads, which takes
 * focus from it, and goes with the last page: once `loading` ends, focus moves to the first of
 * the rows the page added (the `rows` elements inside `list`, each focused at its first link or
 * button), or back to the button when it added none, unless it has gone elsewhere since. Call
 * the returned function as Load more is pressed, before the page is asked for.
 */
export const useLoadMoreFocus = (list: RefObject<HTMLElement | null>, rows: string, loading: boolean) => {
  const pressed = useRef<{ button: Element | null; count: number } | null>(null)
  useEffect(() => {
    if (loading || pressed.current === null) return
    const { button, count } = pressed.current
    pressed.current = null
    const focused = document.activeElement
    if (focused !== null && focused !== document.body && focused !== button) return
    const added = list.current?.querySelectorAll(rows)[count]
    const target = added?.matches('a, button') ? added : added?.querySelector('a, button')
    ;((target ?? (button?.isConnected ? button : null)) as HTMLElement | null)?.focus()
  }, [loading, list, rows])
  return () => {
    pressed.current = { button: document.activeElement, count: list.current?.querySelectorAll(rows).length ?? 0 }
  }
}
