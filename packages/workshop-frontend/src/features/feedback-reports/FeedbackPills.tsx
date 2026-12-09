import { useEffect, useId, useState } from 'react'
import { Link } from '@tanstack/react-router'
import type { OwnFeedbackReport } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import { logRpcFailure } from '../../rpcErrors'
import { feedbackAbout } from './feedbackAbout'
import { FEEDBACK_STATUS_NAMES, firstLine } from './feedbackLabels'
import { leavingLinkProps } from './plainClick'

// How many characters of a report's first line a pill shows.
const PILL_TEXT_LENGTH = 28

const shortened = (line: string) => {
  const characters = Array.from(line)
  return characters.length <= PILL_TEXT_LENGTH
    ? line
    : `${characters.slice(0, PILL_TEXT_LENGTH - 1).join('').trimEnd()}…`
}

// What was read, with the session it was read over: one another session replaced (another account
// signing in) shows nothing of it.
type Listing = { api: object } & ({ reports: OwnFeedbackReport[] } | { failed: true })

// Scrolling clips what is past the row's edges, so a pill's focus ring needs room inside them. As
// tall empty as with pills in it, so that the form below stays where it is while they are read.
const ROW = '-mx-1 flex min-h-8.5 gap-2 overflow-x-auto p-1 [scrollbar-width:thin]'
const PILL = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-kumo-line px-2.5 py-1 text-xs leading-4 text-kumo-default'

/**
 * The user's feedback about one workspace, as a row of pills in the Report feedback dialog, so
 * that a report already filed about it is seen before another is: each pill names a report by the
 * start of its first line and its status, marks a reply not seen yet, and links to the report's
 * thread on the Feedback page. Read once, from the newest page of the user's reports
 * (FEEDBACK_REPORT_PAGE_SIZE), closed ones included. Nothing where none is about the workspace,
 * and one line where the read failed, which holds nothing else up.
 */
export const FeedbackPills = ({ workspaceId, plain, keepsDraft, onLeave }: {
  workspaceId: string
  /** Whether the pills are text and no links, as while the report is sent. */
  plain: boolean
  /** Whether the dialog holds a draft: a pill then opens in another tab. */
  keepsDraft: boolean
  /** Called when a pill is followed in this tab. */
  onLeave: () => void
}) => {
  const { authenticatedApi } = useAuthenticatedApi()
  const [read, setRead] = useState<Listing>()
  const listing = read?.api === authenticatedApi ? read : undefined
  const label = useId()

  useEffect(() => {
    let current = true
    authenticatedApi.listFeedbackReports().then(
      (page) => {
        if (current) setRead({ api: authenticatedApi, reports: feedbackAbout(page.reports, workspaceId) })
      },
      (err: unknown) => {
        if (!current) return
        logRpcFailure('Failed to load the feedback reports about a workspace:', err)
        setRead({ api: authenticatedApi, failed: true })
      },
    )
    return () => { current = false }
  }, [authenticatedApi, workspaceId])

  if (listing !== undefined && 'failed' in listing) {
    return <p className="text-xs text-kumo-subtle">Couldn’t load your feedback about this workspace.</p>
  }
  if (listing?.reports.length === 0) return null

  return (
    <div className="space-y-1">
      <p id={label} className="text-xs text-kumo-subtle">Your feedback about this workspace</p>
      <ul aria-labelledby={label} aria-busy={listing === undefined} className={ROW}>
        {listing?.reports.map((report) => {
          const line = firstLine(report.text)
          const status = FEEDBACK_STATUS_NAMES[report.status]
          const content = (
            <>
              {report.unseen && (
                <span role="img" aria-label="New reply" className="h-2 w-2 shrink-0 rounded-full bg-kumo-brand" />
              )}
              <span>{shortened(line)}</span>
              <span className="text-kumo-subtle">{status}</span>
            </>
          )
          return (
            <li key={report.id} className="flex shrink-0">
              {plain ? <span className={PILL}>{content}</span> : (
                <Link
                  to="/feedback"
                  search={{ report: report.id }}
                  {...leavingLinkProps(keepsDraft, onLeave)}
                  aria-label={`${line}, ${status}${report.unseen ? ', new reply' : ''}`}
                  className={`${PILL} transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring`}
                >
                  {content}
                </Link>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
