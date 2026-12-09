import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { Badge, Button, Dialog, Loader } from '@cloudflare/kumo'
import { ArrowRight, Bug, Plus, X } from '@phosphor-icons/react'
import type { OwnIssueReport } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import { issueFailure } from './issueFailure'
import { ISSUE_STATUS_NAMES, ISSUE_STATUS_VARIANTS, firstLine } from './issueLabels'
import { openIssuesAbout } from './openIssuesAbout'
import { isPlainClick } from './plainClick'
import { ISSUE_DIALOG_CLASS } from './ReportIssueDialog'
import { useReportIssue, type ReportIssueContext } from './ReportIssueHost'

// What was read, with the session it was read over: one another session replaced (another account
// signing in) shows nothing of it.
type Listing = { api: object } & ({ reports: OwnIssueReport[] } | { problem: string })

/**
 * What the account menu's Issues opens where the menu is: Report issue, about the workspace when
 * the menu is in one, the user's open reports about that workspace, so that one already filed is
 * seen before another is, and the way to every report on the Issues page. The list is read from
 * the newest page of the user's reports (ISSUE_REPORT_PAGE_SIZE), which is enough to catch a
 * duplicate. Mounted while it should be open; `onClosed` is called once it has closed, and
 * `opener` then takes focus, as the menu's item is gone by then. Report closes the panel and opens
 * the Report issue dialog at once, which gives `opener` focus when it closes in turn: the dialog
 * takes focus while the panel is closing, so the panel gives none back as it goes.
 */
export const IssuesPanel = ({ context, opener, onClosed }: {
  /** Where the menu is. */
  context: ReportIssueContext
  /** What takes focus once the panel and anything it opened have closed: the menu's trigger. */
  opener: HTMLElement | null
  onClosed: () => void
}) => {
  const { authenticatedApi } = useAuthenticatedApi()
  const reportIssue = useReportIssue()
  const [open, setOpen] = useState(true)
  // Set by Report, whose dialog gives focus back itself.
  const reporting = useRef(false)
  const workspace = context.workspace
  const workspaceId = workspace?.id
  const [read, setRead] = useState<Listing>()
  const listing = read?.api === authenticatedApi ? read : undefined
  const [attempt, setAttempt] = useState(0)
  const body = useRef<HTMLDivElement>(null)
  // Set by Try again, which goes as the list is read again: focus then goes to what replaced it,
  // unless it was taken elsewhere meanwhile.
  const retried = useRef(false)
  const state = listing === undefined ? 'loading' : 'problem' in listing ? 'failed' : 'listed'
  useEffect(() => {
    if (!retried.current || state === 'loading') return
    retried.current = false
    const active = document.activeElement
    if (active !== null && active !== document.body && active.getAttribute('role') !== 'dialog') return
    // Try again once more, or the first report, or Report where none is listed.
    const target = state === 'failed'
      ? body.current?.querySelector<HTMLElement>('[role="alert"] button')
      : body.current?.querySelector<HTMLElement>('section a') ?? body.current?.querySelector<HTMLElement>('button')
    target?.focus()
  }, [state])

  useEffect(() => {
    if (workspaceId === undefined) return
    let current = true
    authenticatedApi.listIssueReports().then(
      (page) => {
        if (current) setRead({ api: authenticatedApi, reports: openIssuesAbout(page.reports, workspaceId) })
      },
      (err: unknown) => {
        if (current) setRead({ api: authenticatedApi, problem: issueFailure(err, 'Couldn’t load your issue reports') })
      },
    )
    return () => { current = false }
  }, [authenticatedApi, workspaceId, attempt])

  const close = () => setOpen(false)
  // A link leaves the panel open when the browser opens it elsewhere.
  const closeFor = (event: MouseEvent) => { if (isPlainClick(event)) close() }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(next) => {
        if (next) return
        if (!reporting.current && opener?.isConnected) opener.focus()
        onClosed()
      }}
    >
      <Dialog className={ISSUE_DIALOG_CLASS} size="lg">
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-kumo-line px-4 py-4 sm:px-6">
          <div className="flex min-w-0 items-start gap-2">
            <Bug size={18} aria-hidden="true" className="mt-px shrink-0 text-kumo-subtle" />
            <div className="min-w-0">
              <Dialog.Title className="text-[15px] font-medium leading-5 tracking-[-0.3px] text-kumo-default">
                Issues
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-[12px] font-normal leading-4 tracking-[-0.2px] text-kumo-subtle">
                Tell this deployment’s admins what went wrong, and follow their replies.
              </Dialog.Description>
            </div>
          </div>
          <Dialog.Close
            render={(props) => (
              <Button {...props} variant="ghost" shape="square" size="sm" icon={<X size={16} />} aria-label="Close" />
            )}
          />
        </div>

        <div ref={body} className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:px-6">
          <Button
            variant="secondary"
            size="sm"
            autoFocus
            icon={<Plus size={14} />}
            className="max-w-full"
            onClick={() => {
              reporting.current = true
              close()
              reportIssue(context, opener)
            }}
          >
            <span className="truncate">
              {workspace === undefined
                ? 'Report issue'
                : `Report an issue with ${workspace.title || 'this workspace'}`}
            </span>
          </Button>

          {workspace !== undefined && (
            listing === undefined ? (
              <Loader aria-label="Loading your open issues about this workspace" />
            ) : 'problem' in listing ? (
              <div role="alert" className="space-y-2 text-sm text-kumo-danger">
                <p>{listing.problem}</p>
                <Button size="sm" variant="secondary" onClick={() => {
                  retried.current = true
                  setRead(undefined)
                  setAttempt((value) => value + 1)
                }}>
                  Try again
                </Button>
              </div>
            ) : listing.reports.length > 0 && (
              <section aria-labelledby="issues-panel-open" className="space-y-1">
                <h3 id="issues-panel-open" className="text-sm font-medium text-kumo-default">
                  Open issues about this workspace
                </h3>
                <ul className="divide-y divide-kumo-line">
                  {listing.reports.map((report) => (
                    <li key={report.id}>
                      <Link
                        to="/issues"
                        search={{ report: report.id }}
                        onClick={closeFor}
                        className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-2.5 transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
                      >
                        {report.unseen && (
                          <span role="img" aria-label="New reply" className="h-2 w-2 shrink-0 rounded-full bg-kumo-brand" />
                        )}
                        <span className="min-w-0 flex-1 truncate text-sm text-kumo-default">{firstLine(report.text)}</span>
                        <Badge variant={ISSUE_STATUS_VARIANTS[report.status]}>{ISSUE_STATUS_NAMES[report.status]}</Badge>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )
          )}
        </div>

        <div className="flex shrink-0 justify-end border-t border-kumo-line px-4 py-3 sm:px-6">
          <Link to="/issues" onClick={closeFor}
            className="inline-flex items-center gap-1 rounded text-sm font-medium text-kumo-brand hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
            See all issues
            <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </Dialog>
    </Dialog.Root>
  )
}
