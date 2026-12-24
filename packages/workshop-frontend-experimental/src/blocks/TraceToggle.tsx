import { useEffect, useRef } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { ArrowDown01Icon } from '@/components/icons'
import './TraceToggle.css'

export type TraceToggleProps = {
  /** Concise summary sentence describing the trace, e.g. "Read layout.tsx and wrote content.md". */
  label: string
  /** Whether the trace content beneath this header is currently expanded. */
  open: boolean
  onToggle: () => void
  /** ID of the collapsible trace region controlled by this button. */
  controls: string
  /** True when a single-step trace has no extra detail to open; draws as a quiet static line. */
  disabled?: boolean
  /** Play a standalone fade-and-glide entrance (used in `LiveTurn` when replacing the exiting mascot). */
  animate?: boolean
  /** Suppresses `[data-arriving]` fade when handing over smoothly from live work. */
  quiet?: boolean
  /** True once a quick-model title replaces the deterministic fallback, enabling a quiet fade-in. */
  animated?: boolean
  /** Identity key for visibility tracking; changing it re-arms `onSeen`. */
  seenKey?: string
  /** Called once when an unnamed trace header enters the viewport. */
  onSeen?: () => void
}

/**
 * Compact expand/collapse summary header for an assistant reply's trace. Replaces the live mascot
 * status row once work finishes and stays identical above committed replies in history.
 */
export const TraceToggle = ({ label, open, onToggle, controls, disabled, animate, quiet, animated, seenKey, onSeen }: TraceToggleProps) => {
  const entrance = animate ? 'trace-toggle-enter' : !quiet && 'arrives-inline'
  const rootRef = useRef<HTMLDivElement & HTMLButtonElement>(null)
  const onSeenRef = useRef(onSeen)
  onSeenRef.current = onSeen
  const observeSeen = onSeen !== undefined

  useEffect(() => {
    if (!observeSeen || typeof IntersectionObserver === 'undefined') return
    const el = rootRef.current
    if (!el) return
    let seen = false
    const observer = new IntersectionObserver((entries) => {
      if (seen) return
      if (entries.at(-1)?.isIntersecting) {
        seen = true
        observer.disconnect()
        onSeenRef.current?.()
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [observeSeen, seenKey])

  if (disabled) {
    return (
      <div
        ref={rootRef}
        className={cn(
          entrance,
          'flex min-h-8 max-w-full items-center ps-3 pe-2.5 text-sm/5 font-medium text-kumo-subtle',
        )}
      >
        {/* Wrapped, not cut short: with nothing to open, this is all that names what the step did. */}
        <span key={animated ? label : undefined} className={cn('min-w-0 wrap-anywhere', animated && 'trace-title-fade')}>
          {label}
        </span>
      </div>
    )
  }

  return (
    <button
      ref={rootRef}
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className={cn(
        entrance,
        'group flex min-h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-xl ps-3 pe-2.5 text-left text-sm/5 font-medium text-kumo-subtle transition-colors hover:text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none',
      )}
    >
      <span key={animated ? label : undefined} className={cn('truncate', animated && 'trace-title-fade')}>
        {label}
      </span>
      <ArrowDown01Icon
        aria-hidden="true"
        weight="bold"
        className={cn(
          'size-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none',
          open && 'rotate-180',
        )}
      />
    </button>
  )
}
