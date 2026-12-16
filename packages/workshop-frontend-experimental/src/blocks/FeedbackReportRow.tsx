import type { ReactNode } from 'react'
import { LinkButton, formatActivity } from '@gadgets/ui'
import { cn } from '@cloudflare/kumo/utils'
import { UnreadDot } from './UnreadDot'

/** A feedback report is listed by the first line of what its reporter wrote. */
export const firstLine = (text: string) => text.trim().split('\n', 1)[0] ?? ''

export type FeedbackReportRowProps = {
  /** What its reporter wrote, of which the first line is shown. */
  text: string
  /** Where it stands, as its reader names it, and anything else said beside that: its priority, who holds it. */
  details: ReactNode
  filedAt: Date
  /** Its address, so that it can be opened in another tab. */
  href?: string
  /** Holds a reply its reader has not seen. */
  unseen?: boolean
  /** It is the one open. */
  current?: boolean
  onOpen: () => void
  /** Pressed, what filters the list by something of the row's, after its link. */
  actions?: ReactNode
}

/**
 * One feedback report in a list: the first line of what was written, which opens it, a dot while a
 * reply waits unseen, and under it where it stands and when it was filed.
 */
export const FeedbackReportRow = ({ text, details, filedAt, href, unseen = false, current = false, onOpen, actions }: FeedbackReportRowProps) => (
  <div className={cn('flex flex-col gap-1 rounded-2xl px-4 py-3 hover:bg-kumo-contrast/5 has-focus-visible:bg-kumo-contrast/5', current && 'bg-kumo-contrast/5')}>
    <LinkButton href={href} onClick={onOpen} aria-current={current ? 'true' : undefined} className="flex min-w-0 items-center gap-2 text-left text-base font-medium text-kumo-default">
      <span className="min-w-0 flex-1 truncate">{firstLine(text)}</span>
      {unseen && <UnreadDot />}
    </LinkButton>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-kumo-subtle">
      {details}
      <time dateTime={filedAt.toISOString()} title={filedAt.toLocaleString()}>{formatActivity(filedAt)}</time>
      {actions}
    </div>
  </div>
)
