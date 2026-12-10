import { useId, useState } from 'react'
import { ArrowDown01Icon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { focusLabel, type DraftFocus } from './composerDraft'

/**
 * What a draft's focus tells the agent is at the spot the viewer is looking at (`spot.context`).
 * Its pill has no room for it, and the pill's card shows it only to a mouse, cut to a few lines,
 * but all of it is sent: so it can all be read before it is, by a tap or from the keyboard too.
 * A line over the draft that opens to the whole of it, as plain text with its line breaks,
 * scrolled where it is long. Nothing for a focus that has no context.
 */
export const ComposerFocusContext = ({ focus }: { focus: DraftFocus | undefined }) => {
  const [open, setOpen] = useState(false)
  const region = useId()
  const context = focus?.spot?.context?.trim()
  if (!focus || !context) return null
  return (
    <div className="flex flex-col gap-1.5 px-4 pt-3 text-sm">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={region}
        onClick={() => setOpen(!open)}
        className="flex w-fit max-w-full items-center gap-1 rounded-md text-start text-kumo-subtle outline-none hover:text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-ring"
      >
        <span className="truncate">What the agent is told is in view</span>
        <ArrowDown01Icon aria-hidden="true" className={cn('size-4 shrink-0 transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        // All of it, as it is sent: scrolled rather than cut short.
        <p
          id={region}
          role="region"
          aria-label={`In view: ${focusLabel(focus)}`}
          tabIndex={0}
          className="max-h-40 overflow-y-auto rounded-xl bg-kumo-tint px-3 py-2 wrap-anywhere whitespace-pre-wrap text-kumo-default outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
        >
          {context}
        </p>
      )}
    </div>
  )
}
