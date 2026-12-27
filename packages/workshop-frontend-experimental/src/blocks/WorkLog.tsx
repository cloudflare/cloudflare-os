import { memo, useRef } from 'react'
import { ToolStep, type ToolStepEntry } from './ToolStep'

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
}

// One step, drawn again only when it changes: a step that is done is the same from then on, while the
// log it is in is new for every word of the step being written, which may be many times a second.
const Step = memo(function Step({ step, open, onToggleStep, fresh }: { step: ToolStepEntry; open: boolean; onToggleStep: (key: string) => void; fresh: boolean }) {
  return <ToolStep entry={step} open={open} onToggle={() => onToggleStep(step.key)} fresh={fresh} />
})

/**
 * How a reply is coming about, or came about: the steps taken since the message before, each
 * opening to what it did. Rendered identically while the agent works (in `LiveTurn`) and
 * above the finished reply in history (`MessageTrace`), so nothing shifts when the reply lands.
 */
export const WorkLog = ({ steps, toggledSteps, onToggleStep, startOpen = false }: WorkLogProps) => {
  // Stable React keys across in-place morphs (`live:thinking` -> first call carrying its reasoning,
  // or `live:thinking` -> durable `thinking:${id}`), so the row updates its label/icon in place
  // without unmounting or replaying `row-enter` from 0px.
  const slotKeys = useRef(new Map<string, string>())
  const nextThinkingSlot = useRef(0)
  const prevSteps = useRef<Array<{ stepKey: string; slotKey: string }>>([])
  const firstSlots = useRef<Set<string>>(undefined)

  if (steps.length === 0) {
    firstSlots.current = undefined
  }

  const hasLiveThinking = steps.some((step) => step.key === 'live:thinking')
  const assigned = steps.map((step, index) => {
    const prev = prevSteps.current[index]
    if (step.key === 'live:thinking') {
      const slotKey = prev?.stepKey === 'live:thinking' ? prev.slotKey : `live-thinking:${nextThinkingSlot.current++}`
      return { step, slotKey }
    }
    const existing = slotKeys.current.get(step.key)
    if (existing) return { step, slotKey: existing }

    const inheritsThinking =
      !hasLiveThinking &&
      prev?.stepKey === 'live:thinking' &&
      (step.type === 'thinking' || (step.type === 'call' && Boolean(step.reasoning)))

    const slotKey = inheritsThinking ? prev.slotKey : step.key
    slotKeys.current.set(step.key, slotKey)
    return { step, slotKey }
  })

  // Record the first non-empty batch of steps so the initial step entering an opening panel does
  // not double-animate (`row-enter` on top of `Collapsible.Panel`); subsequent steps ease in.
  if (!firstSlots.current && assigned.length > 0) {
    firstSlots.current = new Set(assigned.map(({ slotKey }) => slotKey))
  }
  prevSteps.current = assigned.map(({ step, slotKey }) => ({ stepKey: step.key, slotKey }))

  if (assigned.length === 0) return null

  return (
    <div className="flex flex-col gap-0.5 rounded-2xl bg-kumo-base px-1.5 py-2 ring-1 ring-inset ring-kumo-line">
      {assigned.map(({ step, slotKey }) => (
        <Step
          key={slotKey}
          step={step}
          open={toggledSteps.has(step.key) !== startOpen}
          onToggleStep={onToggleStep}
          fresh={!firstSlots.current?.has(slotKey)}
        />
      ))}
    </div>
  )
}
