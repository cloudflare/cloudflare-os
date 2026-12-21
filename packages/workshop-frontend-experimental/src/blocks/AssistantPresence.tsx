import { useEffect, useMemo, useState } from 'react'
import { useReducedMotion } from '@gadgets/ui'
import { Mascot } from '@/components/mascot/Mascot'
import { ShimmerSwitchText } from '@/components/ShimmerSwitchText'
import { useHandler } from '@/hooks/useHandler'
import { useSettledValue } from '@/hooks/useSettledValue'
import './AssistantPresence.css'

export type AssistantPresenceProps = {
  /** The assistant is working on its reply. */
  working: boolean
  /**
   * Optional parent-driven exit flag while the mascot shrinks away (`MASCOT_LEAVE_MS`) so parent
   * orchestration (like deferring a streaming reply or trace toggle) shares one exact clock with
   * this row instead of racing two timers.
   */
  exiting?: boolean
  /** What it is doing right now, e.g. "Running code". It has no closing "…": the wave says it is under way. */
  status?: string
  /** Collapse the status row once the mascot finishes animating out. */
  collapseWhenIdle?: boolean
  /** Collapse without height transition when a trace toggle or streaming reply takes its place. */
  instantRow?: boolean
  /** Clicking the mascot or status toggles showing the trace steps right beneath it. */
  toggle?: { expanded: boolean; onToggle: () => void; controls: string }
}

// What the status says is settled on, not followed: a status that changes faster than it can be read
// is shown once it has held still for a moment, and never held at one thing for longer than a little
// while it keeps changing (`hooks/settler.ts`). What it says first, and first after it was away, is
// shown at once.
const SETTLE = { wait: 600, maxWait: 1800 }

/**
 * Matches `mascotMotion.ts`'s `ARRIVED` (670ms): hold the status row's height (and defer draft
 * text) until the mascot has finished shrinking away before starting the reply on a new line.
 */
export const MASCOT_LEAVE_MS = 700

/**
 * Stationary status header with the original `32px` mascot and shimmering status words. Clicking
 * the mascot or status reveals the live trace steps directly beneath it without ever moving the
 * mascot between rows.
 */
export const AssistantPresence = ({ working, exiting, status, collapseWhenIdle, instantRow, toggle }: AssistantPresenceProps) => {
  // The last thing it said stays written while it fades out.
  const words = useSettledValue(status, SETTLE)
  const reduced = useReducedMotion()

  // When standalone (`exiting === undefined`), keep the status row open for `MASCOT_LEAVE_MS` as
  // the mascot shrinks away so nothing slides up under it.
  const [leave, setLeave] = useState<{ wasWorking: boolean; leaving: boolean; round: number }>({
    wasWorking: working,
    leaving: false,
    round: 0,
  })
  if (working !== leave.wasWorking) {
    setLeave({
      wasWorking: working,
      leaving: exiting === undefined && leave.wasWorking && !working && !reduced,
      round: leave.round + 1,
    })
  }
  useEffect(() => {
    if (!leave.leaving) return
    const timer = setTimeout(
      () => setLeave((now) => (now.round === leave.round ? { ...now, leaving: false } : now)),
      MASCOT_LEAVE_MS,
    )
    return () => clearTimeout(timer)
  }, [leave.leaving, leave.round])

  const handleToggle = useHandler(() => toggle?.onToggle())
  const hasToggle = Boolean(toggle)
  const toggleExpanded = Boolean(toggle?.expanded)
  const toggleControls = toggle?.controls
  const disclosure = useMemo(
    () => (hasToggle && toggleControls ? { label: toggleExpanded ? 'Collapse thinking' : 'Expand thinking', expanded: toggleExpanded, controls: toggleControls } : undefined),
    [hasToggle, toggleExpanded, toggleControls],
  )

  const text = words && (
    <span className="[--fade-enter:300ms] [--fade-lag:200ms]">
      <ShimmerSwitchText active={working} className="text-kumo-default motion-reduce:text-kumo-subtle">{words}</ShimmerSwitchText>
    </span>
  )

  const isLeaving = exiting !== undefined ? exiting : leave.leaving
  const collapsed = !working && !isLeaving && Boolean(collapseWhenIdle)
  const labelHidden = !working || !text

  return (
    <div className="relative flex flex-col text-base/5 text-kumo-subtle">
      {/* Only while working: the settled words stay on the hidden row, and would be read out as current. */}
      <span role="status" className="sr-only">{working ? words : undefined}</span>
      <div
        inert={!working}
        data-collapsed={collapsed || undefined}
        data-instant={instantRow || undefined}
        className="presence-row"
      >
        <div className="min-h-0 overflow-hidden">
          <div className="flex min-h-9 items-center gap-2 ps-2.5 pe-2 pt-1 pb-0.5 text-base/5">
            <Mascot
              emotion="thinking"
              shown={working}
              continues="assistant"
              interactive
              onClick={hasToggle ? handleToggle : undefined}
              disclosure={disclosure}
              hdr={false}
              className="w-7 shrink-0"
            />
            {hasToggle
              ? (
                <button
                  type="button"
                  aria-expanded={toggleExpanded}
                  aria-controls={toggleControls}
                  onClick={handleToggle}
                  data-hidden={labelHidden || undefined}
                  className="presence-label inline-flex min-w-0 cursor-pointer items-center rounded-full text-left text-base/5 font-medium text-kumo-subtle focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none"
                >
                  {text}
                </button>
              )
              : <span data-hidden={labelHidden || undefined} className="presence-label min-w-0 flex-1 font-medium">{text}</span>}
          </div>
        </div>
      </div>
    </div>
  )
}
