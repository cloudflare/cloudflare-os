import { useEffect, useRef, type ReactNode } from 'react'

/** The rail's width, docked or as an overlay. */
export const DETAILS_RAIL_WIDTH = 280

/** Marks the title bar's rail toggle, which a click outside the overlay must not count as. */
export const RAIL_TOGGLE_ATTRIBUTE = 'data-details-rail-toggle'

/**
 * The details rail: the project's inventory as cards, one file each, given as `children`. Docked,
 * it is a column right of the chat, between it and any open pane. Where it doesn't fit there it
 * is an overlay on the chat's right edge, and on a gadget's page (no chat) one on the pane's left
 * edge, which Escape or a click elsewhere closes.
 */
const DetailsRail = ({ placement, onDismiss, children }: {
  placement: 'docked' | 'overlay-right' | 'overlay-left'
  /** Closes the overlay. */
  onDismiss: () => void
  children: ReactNode
}) => {
  const ref = useRef<HTMLElement>(null)
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss

  useEffect(() => {
    if (placement === 'docked') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onDismissRef.current()
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target
      if (!(target instanceof Element)) return
      if (ref.current?.contains(target) || target.closest(`[${RAIL_TOGGLE_ATTRIBUTE}]`)) return
      // A menu or dialog opened from a row is portaled outside the rail, and still part of it.
      if (target.closest('[role="menu"], [role="dialog"]')) return
      onDismissRef.current()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [placement])

  return (
    <aside
      ref={ref}
      aria-label="Details"
      className={`flex shrink-0 flex-col overflow-y-auto border-kumo-line bg-kumo-base ${
        placement === 'docked' ? 'border-l'
          : placement === 'overlay-right' ? 'absolute inset-y-0 right-0 z-20 border-l'
          : 'absolute inset-y-0 left-0 z-20 border-r'
      }`}
      style={{ width: DETAILS_RAIL_WIDTH }}
    >
      {children}
    </aside>
  )
}

export default DetailsRail
