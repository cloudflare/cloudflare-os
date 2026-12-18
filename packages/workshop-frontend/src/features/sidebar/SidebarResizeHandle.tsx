import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from './sidebarPrefs'

const KEY_STEP = 16

/**
 * The expanded sidebar's right edge, dragged to resize it: a separator over the sidebar's border,
 * wider than it looks. Arrow keys move it too, Home and End to its limits, and a double click (or
 * Enter) returns it to the default width.
 */
const SidebarResizeHandle = ({ width, onWidthChange }: {
  width: number
  /** `persist` is false while a drag is under way and true once it ends. */
  onWidthChange: (width: number, persist: boolean) => void
}) => {
  // Where the drag started, so the edge follows the pointer whatever the sidebar's left offset.
  const drag = useRef<{ startX: number; startWidth: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    if (!dragging) return
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    return () => {
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
  }, [dragging])

  const widthAt = (e: PointerEvent<HTMLDivElement>) =>
    drag.current ? drag.current.startWidth + e.clientX - drag.current.startX : width

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { startX: e.clientX, startWidth: width }
    setDragging(true)
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current) onWidthChange(widthAt(e), false)
  }
  const onPointerEnd = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    onWidthChange(e.type === 'pointercancel' ? drag.current.startWidth : widthAt(e), true)
    drag.current = null
    setDragging(false)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = e.key === 'ArrowLeft' ? width - KEY_STEP
      : e.key === 'ArrowRight' ? width + KEY_STEP
      : e.key === 'Home' ? SIDEBAR_MIN_WIDTH
      : e.key === 'End' ? SIDEBAR_MAX_WIDTH
      : e.key === 'Enter' ? SIDEBAR_DEFAULT_WIDTH
      : null
    if (next === null) return
    e.preventDefault()
    onWidthChange(next, true)
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      className="group/resize absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize touch-none outline-none"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onDoubleClick={() => onWidthChange(SIDEBAR_DEFAULT_WIDTH, true)}
      onKeyDown={onKeyDown}
    >
      {/* Over the sidebar's own hairline, drawn only while the edge is hovered, dragged or focused. */}
      <div
        className={`mx-auto h-full w-0.5 transition-colors group-hover/resize:bg-kumo-line group-focus-visible/resize:bg-kumo-ring ${
          dragging ? 'bg-kumo-line' : ''
        }`}
      />
    </div>
  )
}

export default SidebarResizeHandle
