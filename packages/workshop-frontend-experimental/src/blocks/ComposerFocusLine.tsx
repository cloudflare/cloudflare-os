import { AnimatePresence, motion } from 'motion/react'
import { Button, useReducedMotion } from '@gadgets/ui'
import { FormatIcon } from '@/components/FormatIcon'
import { Cancel01Icon } from '@/components/icons'
import { focusSpoken, spotParts, type DraftFocus } from './composerDraft'

const TRANSITION = { duration: 0.18, ease: [0.25, 0.1, 0.25, 1] } as const

/**
 * What a focus is called on its line: the spot, where its page named one, with where it is kept
 * whole and what is there cut short where there is no room; or the gadget. Where it is is cut
 * short too once it is long, or by itself wider than the line, so that it stays clear of the ×.
 */
const Name = ({ focus: { title, spot } }: { focus: DraftFocus }) => {
  if (!spot) return <span className="min-w-0 truncate">{title}</span>
  const { where, what } = spotParts(spot.label)
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="max-w-[min(10rem,100%)] shrink-0 truncate">{where}</span>
      {/* Read as one, where it is read as text: the gap between them is the flex box's. */}
      {what && <>{' '}<span className="min-w-0 truncate">› {what}</span></>}
    </span>
  )
}

const Line = ({ focus, onRemove }: { focus: DraftFocus; onRemove: () => void }) => {
  // With the gadget it is in, for whoever wants to be sure: its title is beside the chat already.
  const whole = focusSpoken(focus)
  return (
    <div className="flex h-9 items-center gap-2 rounded-[15px] bg-kumo-tint ps-3 pe-1.5 text-sm">
      <FormatIcon name={focus.icon} className="size-4 shrink-0 text-kumo-subtle" />
      <span title={whole} className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="shrink-0 text-kumo-subtle">Agent sees</span>
        <span className="flex min-w-0 text-kumo-default"><Name focus={focus} /></span>
      </span>
      <Button
        variant="ghost"
        icon={<Cancel01Icon weight="bold" />}
        aria-label={`Don’t let the agent see ${whole}`}
        title="Remove"
        onClick={onRemove}
        className="size-6 !text-kumo-subtle hover:!text-kumo-default focus-visible:!text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-ring not-data-disabled:hover:bg-transparent [&>svg]:size-3"
      />
    </div>
  )
}

/**
 * What the viewer is looking at beside the draft, which its message tells the agent so that
 * "change the title" means this slide's: a line at the top of the composer that says so, drawn
 * with the gadget's own icon, as the pane beside the chat draws it, and named by the spot, or by
 * the gadget where its page names none. What the agent is told of the spot is what is on screen
 * there, so it is not said again. Its × takes it off this message, as a connection's line does,
 * and it comes and goes as one does. Nothing, with no `focus`.
 */
export const ComposerFocusLine = ({ focus, onRemove }: { focus: DraftFocus | undefined; onRemove: () => void }) => {
  const transition = useReducedMotion() ? { duration: 0 } : TRANSITION
  return (
    <AnimatePresence initial={false}>
      {focus && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          transition={transition}
          className="overflow-hidden"
        >
          <div className="px-1.5 pt-1.5">
            <Line focus={focus} onRemove={onRemove} />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
