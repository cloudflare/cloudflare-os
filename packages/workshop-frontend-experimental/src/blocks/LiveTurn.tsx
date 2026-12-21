import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Collapsible } from '@cloudflare/kumo/primitives/collapsible'
import { cn } from '@cloudflare/kumo/utils'
import { isMotionOff } from '@gadgets/ui'
import '@/components/Disclosure.css'
import { arrival } from './arrival'
import { AssistantPresence } from './AssistantPresence'
import { hasStepDetail, ToolStepDetail, type ToolStepEntry } from './ToolStep'
import { traceSummary } from './traceSummary'
import { TraceToggle } from './TraceToggle'
import { WorkLog } from './WorkLog'
import './AssistantPresence.css'

export type LiveTurnProps = {
  /** Whether the agent is actively working on pre-draft steps (shows the stationary 32px mascot up top). */
  beforeWorking: boolean
  /** True while the pre-draft mascot is animating out (`MASCOT_LEAVE_MS`) before the toggle or reply renders. */
  beforeExiting?: boolean
  /** Whether the agent is actively working on post-draft steps (shows the stationary 32px mascot below the draft). */
  afterWorking: boolean
  /** True while the post-draft mascot is animating out (`MASCOT_LEAVE_MS`). */
  afterExiting?: boolean
  /** Current shimmering status label, e.g. "Running code" or "Floating ideas". */
  status?: string
  /** Trace steps that happened before the current streaming reply (or so far when no reply is streaming). */
  beforeSteps: ToolStepEntry[]
  /** Whether `beforeSteps` are currently shown open beneath the header. */
  beforeOpen: boolean
  /** Release `beforeSteps` without height transition on commit handover or promotion. */
  beforeInstant?: boolean
  /** Show the trace expand/collapse toggle above `beforeSteps` once the mascot has exited. */
  beforeTraceToggle?: boolean
  /** Toggle handler for expanding/collapsing the live trace panel. */
  onToggleTrace?: () => void
  /** The reply currently streaming inline (rendered only after the mascot finishes animating out). */
  draft?: ReactNode
  /** Trace steps that started after the current streaming reply in the same step. */
  afterSteps: ToolStepEntry[]
  /** Whether `afterSteps` are currently shown open beneath the post-draft status header. */
  afterOpen: boolean
  /** Release `afterSteps` without height transition when promoted to `beforeSteps` on commit. */
  afterInstant?: boolean
  /** Keys of individual steps opened or put away by hand. */
  toggledSteps: ReadonlySet<string>
  onToggleStep: (key: string) => void
  /** Every step with detail starts open (Expanded thinking mode). */
  startOpen?: boolean
  /** Collapse the status header when idle (e.g. turn finished or cards sit below it). */
  collapseWhenIdle?: boolean
  /** Stable ID for the live trace region, referenced by the header's `aria-controls`. */
  panelId: string
}

/**
 * The live, in-progress turn rendered chronologically:
 * 1. Stationary `32px` mascot + status header up top (or the trace summary toggle once work finishes
 *    and the mascot has animated out), with trace steps (or the single step's detail directly)
 *    expanding cleanly beneath it.
 * 2. The streaming inline reply on a new line below, rendered strictly after the mascot exits.
 * 3. Any post-draft tool work in the same step, with its own stationary status header above its steps.
 */
export const LiveTurn = ({
  beforeWorking,
  beforeExiting,
  afterWorking,
  afterExiting,
  status,
  beforeSteps,
  beforeOpen,
  beforeInstant,
  beforeTraceToggle,
  onToggleTrace,
  draft,
  afterSteps,
  afterOpen,
  afterInstant,
  toggledSteps,
  onToggleStep,
  startOpen,
  collapseWhenIdle,
  panelId,
}: LiveTurnProps) => {
  const showTraceToggle = Boolean(beforeTraceToggle) && !beforeWorking && !beforeExiting && beforeSteps.length > 0 && onToggleTrace !== undefined
  const singleBefore = showTraceToggle && beforeSteps.length === 1 ? beforeSteps[0] : undefined
  const beforeToggleDisabled = singleBefore !== undefined && !hasStepDetail(singleBefore)
  const beforePanelOpen = beforeOpen && !beforeToggleDisabled
  const beforeToggle = onToggleTrace
    ? { expanded: beforeOpen, onToggle: onToggleTrace, controls: panelId }
    : undefined
  const afterPanelId = `${panelId}-after`
  const afterToggle = onToggleTrace
    ? { expanded: afterOpen, onToggle: onToggleTrace, controls: afterPanelId }
    : undefined
  // The reply is held back while the mascot leaves, so it comes in with lines already written. What
  // is under the turn (a card waiting on the user) would drop by all of them at once: the room the
  // reply adds opens on the arrival clock instead, as a row's does, while the reply lays out and goes
  // on streaming as it is. Only what the turn grew by opens: the mascot's row it replaces gave some back.
  const stage = useRef<HTMLDivElement>(null)
  const stageHeight = useRef(0)
  useLayoutEffect(() => {
    const element = stage.current!
    stageHeight.current = element.getBoundingClientRect().height
    const watch = new ResizeObserver(() => {
      stageHeight.current = element.getBoundingClientRect().height
    })
    watch.observe(element)
    return () => watch.disconnect()
  }, [])
  const hasDraft = draft !== undefined
  useLayoutEffect(() => {
    const element = stage.current
    if (!hasDraft || !element) return
    const height = element.getBoundingClientRect().height
    const grew = height - stageHeight.current
    stageHeight.current = height
    if (isMotionOff() || grew < 1) return
    // A transition outranks an animation, so the stylesheet's own, of an idle turn's margin (`data-empty`)
    // that may have begun as the reply came, is finished first; the margin this ends on is left to it.
    for (const running of element.getAnimations()) {
      if (running instanceof CSSTransition && running.transitionProperty === 'margin-bottom') running.finish()
    }
    const opening = element.animate(
      [{ offset: 0, marginBottom: `${-grew}px`, clipPath: `inset(0 0 ${grew}px 0)` }, { offset: 1, clipPath: 'inset(0 0 0 0)' }],
      arrival(),
    )
    // A reply done before its room has opened becomes a row of the conversation as tall as it is: what
    // is under the turn goes the rest of the way at once, rather than staying up over the reply.
    return () => opening.finish()
  }, [hasDraft])

  const stageEmpty =
    !beforeWorking &&
    !beforeExiting &&
    !showTraceToggle &&
    !beforePanelOpen &&
    draft === undefined &&
    !afterWorking &&
    !afterExiting &&
    !afterOpen &&
    Boolean(collapseWhenIdle)

  return (
    <div
      ref={stage}
      data-live-turn=""
      data-empty={stageEmpty || undefined}
      className="live-turn-stage flex flex-col text-kumo-subtle"
    >
      {showTraceToggle
        ? (
          <div className="max-w-full pt-1">
            <TraceToggle
              label={traceSummary(beforeSteps)}
              open={beforePanelOpen}
              onToggle={onToggleTrace}
              controls={panelId}
              disabled={beforeToggleDisabled}
              animate
            />
          </div>
        )
        : (
          <AssistantPresence
            working={beforeWorking}
            exiting={beforeExiting}
            status={status}
            collapseWhenIdle={collapseWhenIdle || Boolean(beforeTraceToggle) || draft !== undefined}
            instantRow={showTraceToggle || draft !== undefined}
            toggle={beforeToggle}
          />
        )}
      <Collapsible.Root open={beforePanelOpen} className="flex min-w-0 flex-col">
        <Collapsible.Panel
          id={panelId}
          data-instant={beforeInstant || undefined}
          className="disclosure-panel live-turn-panel"
        >
          <div className={cn('pt-1', draft !== undefined && 'pb-2.5')}>
            {singleBefore
              ? (hasStepDetail(singleBefore) && <ToolStepDetail entry={singleBefore} />)
              : (
                <WorkLog
                  steps={beforeSteps}
                  toggledSteps={toggledSteps}
                  onToggleStep={onToggleStep}
                  startOpen={startOpen}
                />
              )}
          </div>
        </Collapsible.Panel>
      </Collapsible.Root>
      {draft !== undefined && (
        <div className={cn('w-full', showTraceToggle ? 'pt-3' : 'pt-2')}>{draft}</div>
      )}
      {(afterWorking || afterExiting || afterSteps.length > 0) && (
        // Reserve the exact vertical space (`34px` quiet footer + `8px` list gap = `42px`) that
        // the committed `MessageBubble` will occupy above the next `LiveTurn`, so the mascot does
        // not jump when a text + toolCall step commits.
        <div className="flex flex-col pt-[42px]">
          <AssistantPresence
            working={afterWorking}
            exiting={afterExiting}
            status={status}
            collapseWhenIdle
            toggle={afterToggle}
          />
          <Collapsible.Root open={afterOpen} className="flex min-w-0 flex-col">
            <Collapsible.Panel
              id={afterPanelId}
              data-instant={afterInstant || undefined}
              className="disclosure-panel live-turn-panel"
            >
              <div className="pt-1">
                <WorkLog
                  steps={afterSteps}
                  toggledSteps={toggledSteps}
                  onToggleStep={onToggleStep}
                  startOpen={startOpen}
                />
              </div>
            </Collapsible.Panel>
          </Collapsible.Root>
        </div>
      )}
    </div>
  )
}
