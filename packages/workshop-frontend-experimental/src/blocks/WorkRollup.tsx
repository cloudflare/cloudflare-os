import { useEffect, useRef, type ReactNode } from 'react'
import { Badge, cn } from '@cloudflare/kumo'
import { Disclosure } from '@/components/Disclosure'
import './ToolStep.css'

export type WorkRollupProps = {
  /** Quick-model whole-turn title once resolved, or undefined to show the fallback label. */
  title?: string
  /** Total steps across all folded phases and trailing work. */
  stepCount: number
  /** Number of failed tool calls across all folded steps. */
  errorCount: number
  open: boolean
  onToggle: () => void
  /** Identity key for visibility tracking; changing it re-arms `onSeen`. */
  seenKey?: string
  /** Called once when the collapsed summary row enters the viewport. */
  onSeen?: () => void
  children: ReactNode
}

/**
 * Collapsible whole-turn summary row for long settled turns (3+ work phases) above the final
 * reply: shows one quiet title line with optional error badge and step count, and opens to the
 * intermediate updates and phases beneath a left guide rail.
 */
export const WorkRollup = ({
  title,
  stepCount,
  errorCount,
  open,
  onToggle,
  seenKey,
  onSeen,
  children,
}: WorkRollupProps) => {
  const rowRef = useRef<HTMLDivElement>(null)
  const onSeenRef = useRef(onSeen)
  onSeenRef.current = onSeen
  const hasOnSeen = onSeen !== undefined

  useEffect(() => {
    if (!hasOnSeen) return
    const el = rowRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    let fired = false
    const observer = new IntersectionObserver((entries) => {
      if (fired) return
      const last = entries.at(-1)
      if (!last?.isIntersecting) return
      fired = true
      observer.disconnect()
      onSeenRef.current?.()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasOnSeen, seenKey])

  const label = title ?? `Worked through ${stepCount} steps`

  return (
    <div ref={rowRef} className="flex min-w-0 flex-col">

      <Disclosure
        open={open}
        onToggle={onToggle}
        triggerClassName="min-h-9 w-fit max-w-full gap-2 px-1.5 py-1.5 text-[13px]/5 font-normal"
        summary={
          <span className="flex min-w-0 items-center gap-2">
            <span key={label} className={cn('min-w-0 truncate', title && 'work-summary-fade')}>
              {label}
            </span>
            {errorCount > 0 && (
              <Badge variant="error">{errorCount === 1 ? '1 error' : `${errorCount} errors`}</Badge>
            )}
            {title && (
              <span className="shrink-0 text-xs text-kumo-inactive">{stepCount} steps</span>
            )}
          </span>
        }
      >
        <div className="ms-2.5 flex min-w-0 flex-col gap-3 border-s border-kumo-line ps-3 pt-1.5">
          {children}
        </div>
      </Disclosure>
    </div>
  )
}
