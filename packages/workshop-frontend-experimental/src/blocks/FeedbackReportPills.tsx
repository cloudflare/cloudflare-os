import type { OwnFeedbackReport } from '@gadgets/workshop-shared/api'
import { LinkButton } from '@gadgets/ui'
import { cn } from '@cloudflare/kumo/utils'
import { firstLine } from './FeedbackReportRow'
import { FEEDBACK_STATUS_NAMES } from './feedbackLabels'

/** A report a pill stands for, as its reporter reads it. */
export type FeedbackPillReport = Pick<OwnFeedbackReport, 'id' | 'text' | 'status' | 'unseen'>

// How much of a report's first line a pill shows.
const PILL_TEXT_LENGTH = 28

/** The first line of `text` as a pill shows it: cut short, with an ellipsis, where it is longer. */
export const pillText = (text: string) => {
  // By code point, so that a character written as a pair is never cut in two.
  const characters = Array.from(firstLine(text))
  return characters.length > PILL_TEXT_LENGTH ? `${characters.slice(0, PILL_TEXT_LENGTH).join('').trimEnd()}…` : characters.join('')
}

/** The room the row takes, for what holds its place while its reports are read. */
export const FEEDBACK_PILLS_ROOM = 'h-11'

const PILL = 'flex h-8 items-center gap-1.5 rounded-full px-3 text-sm whitespace-nowrap ring-1 ring-kumo-line'
const PRESSED = 'outline-none hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring'

export type FeedbackReportPillsProps = {
  /** What the reports are, which names the row. */
  label: string
  reports: FeedbackPillReport[]
  /** A report's address on the Feedback page. */
  hrefOf: (id: string) => string
  /** Goes to a report in place. */
  onOpen: (id: string) => void
  /**
   * Where a pill opens its report: `here`, in place; `newTab`, which leaves what is here as it is
   * (a draft); or `nowhere`, drawn but not to be pressed.
   */
  opens?: 'here' | 'newTab' | 'nowhere'
}

/**
 * Feedback reports as one row of pills that scrolls sideways under a thin scrollbar: each the
 * start of its report's first line and where it stands, with a dot while a reply waits unseen, and
 * a link to the report on the Feedback page.
 */
export const FeedbackReportPills = ({ label, reports, hrefOf, onOpen, opens = 'here' }: FeedbackReportPillsProps) => (
  <div className={FEEDBACK_PILLS_ROOM}>
    {/* Scrolling clips what is past its edges, so a pill's focus ring needs room inside them, and
        the scrollbar, where it takes room, has it under the pills. */}
    <ul aria-label={label} className="-mx-1 flex h-13 items-start gap-1.5 overflow-x-auto overflow-y-hidden px-1 pt-1 [scrollbar-width:thin]">
      {reports.map((report) => {
        const shown = pillText(report.text)
        const status = FEEDBACK_STATUS_NAMES[report.status]
        const name = `${shown}, ${status}${report.unseen ? ', new reply' : ''}`
        const content = (
          <>
            {report.unseen && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-kumo-brand" />}
            <span className="text-kumo-default">{shown}</span>
            <span className="text-kumo-subtle">{status}</span>
          </>
        )
        return (
          <li key={report.id} className="flex shrink-0">
            {opens === 'nowhere' && <span className={PILL}>{content}</span>}
            {opens === 'newTab' && (
              <a href={hrefOf(report.id)} target="_blank" rel="noopener noreferrer" aria-label={name} className={cn(PILL, PRESSED)}>{content}</a>
            )}
            {opens === 'here' && (
              <LinkButton href={hrefOf(report.id)} onClick={() => onOpen(report.id)} aria-label={name} className={cn(PILL, PRESSED)}>{content}</LinkButton>
            )}
          </li>
        )
      })}
    </ul>
  </div>
)
