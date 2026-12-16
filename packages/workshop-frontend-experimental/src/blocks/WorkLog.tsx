import { memo, useEffect, useRef } from 'react'
import { Badge } from '@cloudflare/kumo'
import { Disclosure } from '@/components/Disclosure'
import { MascotSlot, usePresenceSlot } from './presenceSlot'
import { ToolStep, type ToolStepEntry } from './ToolStep'

export type WorkLogSummary = {
  /** Short summary shown when settled multi-step work is folded under one row. */
  label: string
  /** Optional step count shown quietly beside a resolved summary title. */
  stepCount?: number
  /** True once a quick-model title replaces the fallback, enabling a quiet fade-in. */
  animated?: boolean
  /** Whether the steps beneath the summary row are expanded. */
  open: boolean
  onToggle: () => void
  /** Identity key for visibility tracking; changing it re-arms `onSeen`. */
  seenKey?: string
  /** Called once when an unnamed summary row enters the viewport. */
  onSeen?: () => void
}

export type WorkLogProps = {
  /** The steps so far, oldest first. The last may be what is happening right now. */
  steps: ToolStepEntry[]
  /** The keys of the steps opened or put away by hand: the others are as `startOpen` has them. */
  toggledSteps: ReadonlySet<string>
  /** Hand it one that stays the same (`useHandler`), or every step is drawn again whenever one is. */
  onToggleStep: (key: string) => void
  /**
   * Every step that has something to show starts open: for what is being watched as it happens, and what
   * was, rather than what is looked back on, whose steps start as one line each.
   */
  startOpen?: boolean
  /**
   * Optional collapsible summary row wrapping settled multi-step work (`steps.length >= 2` when
   * not live beside the mascot).
   */
  summary?: WorkLogSummary
}

// One step, drawn again only when it changes: a step that is done is the same from then on, while the
// log it is in is new for every word of the step being written, which may be many times a second.
const Step = memo(function Step({ step, open, onToggleStep, fresh }: { step: ToolStepEntry; open: boolean; onToggleStep: (key: string) => void; fresh: boolean }) {
  return <ToolStep entry={step} open={open} onToggle={() => onToggleStep(step.key)} fresh={fresh} />
})

/**
 * How a reply is coming about, or came about: the steps taken since the message before, each
 * opening to what it did. Inside the assistant's presence the mascot is the last row, after them all, saying
 * it waits for the agent until there are steps, and alone after; the steps come in above it, and it goes
 * down with them. Above a message it is the history that led up to it, with the same rows.
 */
export const WorkLog = ({ steps, toggledSteps, onToggleStep, startOpen = false, summary }: WorkLogProps) => {
  // The steps there were when it was first shown: the ones after come in, as they are made, and these are simply there.
  const first = useRef(new Set(steps.map((step) => step.key)))
  const withMascot = !!usePresenceSlot()
  const grouped = !withMascot && summary !== undefined && steps.length >= 2

  const summaryRef = useRef<HTMLDivElement>(null)
  const onSeenRef = useRef(summary?.onSeen)
  onSeenRef.current = summary?.onSeen
  const observeSeen = grouped && summary.onSeen !== undefined
  const seenKey = summary?.seenKey

  useEffect(() => {
    if (!observeSeen || typeof IntersectionObserver === 'undefined') return
    const el = summaryRef.current
    if (!el) return
    let seen = false
    const observer = new IntersectionObserver((entries) => {
      if (seen) return
      if (entries.some((entry) => entry.isIntersecting)) {
        seen = true
        observer.disconnect()
        onSeenRef.current?.()
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [observeSeen, seenKey])

  const rows = steps.map((step) => (
    <Step key={step.key} step={step} open={toggledSteps.has(step.key) !== startOpen} onToggleStep={onToggleStep} fresh={!first.current.has(step.key)} />
  ))

  const errorCount = steps.filter((step) => step.type === 'call' && step.error).length

  if (grouped) {
    return (
      <div ref={summaryRef} className="flex min-w-0 flex-col">
        <Disclosure
          open={summary.open}
          onToggle={summary.onToggle}
          triggerClassName="min-h-9 gap-2 px-1.5 py-1.5 text-[13px]/5 font-normal"
          summary={
            <span className="flex min-w-0 items-center gap-1.5">
              <span key={summary.animated ? summary.label : undefined} className={summary.animated ? 'work-summary-fade truncate' : 'truncate'}>
                {summary.label}
              </span>
              {errorCount > 0 && (
                <Badge variant="error">{errorCount === 1 ? '1 error' : `${errorCount} errors`}</Badge>
              )}
              {summary.stepCount !== undefined && (
                <span className="shrink-0 text-xs text-kumo-inactive">{summary.stepCount} steps</span>
              )}
            </span>
          }
        >
          <div className="ms-2.5 flex flex-col border-s border-kumo-line ps-2.5">{rows}</div>
        </Disclosure>
      </div>
    )
  }

  return (
    <div className="flex flex-col">
      {rows}
      {/* The mascot alone once there are steps, which say what it is doing. Before there are, it says it waits, or
          the steps would be nothing but it; its words waiting for it to be there as the steps open. */}
      {withMascot && (
        <div className="group flex min-h-10 items-center gap-2 px-1.5 text-[13px]/5">
          <MascotSlot holdUntilArrived />
          {steps.length === 0 && (
            <span className="min-w-0 truncate text-kumo-default transition-opacity duration-500 group-has-data-waiting:opacity-0 group-has-data-waiting:transition-none motion-reduce:transition-none">
              Waiting for the agent…
            </span>
          )}
        </div>
      )}
      {steps.length === 0 && !withMascot && <p className="min-h-10 ps-10.5 text-[13px]/10 text-kumo-inactive">Nothing to show yet.</p>}
    </div>
  )
}
