import { useEffect } from 'react'
import { useHandler } from './useHandler'

// What takes Escape for itself, whether or not it says so on the event: something open over the
// page, which Escape closes, and a field being written in, which it leaves as it was.
const OVER_THE_PAGE = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'
const WRITTEN_IN = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

/**
 * Whether a key pressed goes back from a page: Escape alone, which nothing took before it reached
 * the window, pressed with nothing open over the page and outside any field. Pressed, not held:
 * a key held down says itself again, after what took it first is gone, and on the page gone back to.
 */
export const goesBack = (event: KeyboardEvent) =>
  event.key === 'Escape' && !event.repeat && !event.defaultPrevented && !event.isComposing &&
  !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) &&
  !(event.target instanceof Element && event.target.closest(WRITTEN_IN)) &&
  !document.querySelector(OVER_THE_PAGE)

/**
 * Escape goes back from a page that is a step in from another, as its Back button does: a chat's
 * settings to the chat, a blueprint to the blueprints. Not while `onBack` is undefined.
 */
export const useEscapeBack = (onBack: (() => void) | undefined) => {
  const back = useHandler(() => onBack?.())
  const there = onBack !== undefined
  useEffect(() => {
    if (!there) return
    const pressed = (event: KeyboardEvent) => {
      if (goesBack(event)) back()
    }
    window.addEventListener('keydown', pressed)
    return () => window.removeEventListener('keydown', pressed)
  }, [there, back])
}
