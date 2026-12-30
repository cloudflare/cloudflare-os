import type { ReactNode } from 'react'
import { Collapsible } from '@cloudflare/kumo/primitives/collapsible'
import { ArrowDown01Icon, CheckmarkCircle02Icon, FoldVerticalIcon, GitMergeIcon, UndoIcon, type Icon } from '@/components/icons'
import '@/components/Disclosure.css'

export type FeedDividerKind = 'compaction' | 'changes' | 'merge' | 'revert'

const ICONS: Record<FeedDividerKind, Icon> = {
  compaction: FoldVerticalIcon,
  changes: CheckmarkCircle02Icon,
  merge: GitMergeIcon,
  revert: UndoIcon,
}

export type FeedDividerProps = {
  children: string
  /** Which kind of point it marks, picking its inline icon. */
  kind?: FeedDividerKind
  /**
   * What the point it marks has to say for whoever asks, such as what a compaction left the agent
   * to work from: its row opens in place like a trace step. It starts out shut.
   */
  details?: { open: boolean; onToggle: () => void; content: ReactNode }
}

/**
 * An inline timeline marker in the conversation, styled like a quiet `ToolStep` row: where the
 * context was compacted, or what a person did to the chat's changes. One with more to say opens
 * in place beneath the label column.
 */
export const FeedDivider = ({ children, kind, details }: FeedDividerProps) => {
  const MarkIcon = ICONS[kind ?? (details ? 'compaction' : 'changes')]
  const mark = (
    <span className="grid h-6 w-6 shrink-0 place-items-center">
      <MarkIcon aria-hidden="true" className="size-4" />
    </span>
  )

  if (!details) {
    return (
      <div className="flex min-h-8 items-center gap-2 ps-2 pe-3 text-base/5 text-kumo-subtle">
        {mark}
        {/* Wrapped, not cut short: it names what was kept, and there is nothing to open for the rest. */}
        <span className="min-w-0 wrap-anywhere">{children}</span>
      </div>
    )
  }

  return (
    <Collapsible.Root
      open={details.open}
      onOpenChange={(next) => next !== details.open && details.onToggle()}
      className="flex min-w-0 flex-col rounded-xl text-base/5 text-kumo-subtle"
    >
      <Collapsible.Trigger className="group flex min-h-8 w-fit max-w-full cursor-pointer items-center gap-2 self-start rounded-xl ps-2 pe-3 text-left text-kumo-subtle hover:text-kumo-default focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none">
        {mark}
        <span className="min-w-0 truncate">{children}</span>
        <ArrowDown01Icon
          aria-hidden="true"
          weight="bold"
          className="size-3 shrink-0 transition-transform duration-300 group-data-panel-open:rotate-180 motion-reduce:transition-none"
        />
      </Collapsible.Trigger>
      <Collapsible.Panel className="disclosure-panel">
        <div className="pt-0 pe-4 pb-2.5 ps-10">{details.content}</div>
      </Collapsible.Panel>
    </Collapsible.Root>
  )
}
