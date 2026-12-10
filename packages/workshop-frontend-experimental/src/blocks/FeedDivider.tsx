import type { ReactNode } from 'react'
import { Collapsible } from '@cloudflare/kumo/primitives/collapsible'
import { ArrowRight01Icon } from '@/components/icons'
import '@/components/Disclosure.css'

export type FeedDividerProps = {
  children: string
  /**
   * What the point it marks has to say for whoever asks, such as what a compaction left the agent
   * to work from: its label is then what opens it, under the rule. It starts out shut.
   */
  details?: { open: boolean; onToggle: () => void; content: ReactNode }
}

const Rule = () => <span aria-hidden="true" className="h-px flex-1 bg-kumo-line" />

/**
 * A labelled rule across the conversation, marking a point rather than a message: where the
 * context was cut, or something a person did to the chat's changes. One with more to say opens to
 * it, in the room the rule keeps under itself.
 */
export const FeedDivider = ({ children, details }: FeedDividerProps) => {
  if (!details) {
    return (
      <div role="separator" aria-label={children} className="flex items-center gap-3 px-2 py-8 text-xs font-medium text-kumo-subtle">
        <Rule />
        {children}
        <Rule />
      </div>
    )
  }
  return (
    // A button is not a rule, so nothing here is called one: the lines are for the eye, and the
    // label says what the point is. As tall shut as one that does not open.
    <Collapsible.Root
      open={details.open}
      onOpenChange={(next) => next !== details.open && details.onToggle()}
      className="flex flex-col px-2 py-7"
    >
      <div className="flex items-center gap-3 text-xs font-medium text-kumo-subtle">
        <Rule />
        <Collapsible.Trigger className="group flex cursor-pointer items-center gap-1.5 rounded-full px-2 py-1 hover:text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none">
          {children}
          <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3 shrink-0 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none" />
        </Collapsible.Trigger>
        <Rule />
      </div>
      <Collapsible.Panel className="disclosure-panel">
        <div className="pt-4">{details.content}</div>
      </Collapsible.Panel>
    </Collapsible.Root>
  )
}
