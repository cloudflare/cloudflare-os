import { useEffect, useRef } from 'react'
import type { OwnIssueReport } from '@gadgets/workshop-shared/api'
import { ArrowRight01Icon, Bug01Icon, Cancel01Icon, PlusSignIcon } from '@/components/icons'
import { Button, Dialog, LinkButton, ListGroup, Tag } from '@gadgets/ui'
import { IssueReportRow } from './IssueReportRow'
import { ISSUE_STATUS_NAMES } from './issueLabels'

/** A report the panel lists, as its reporter reads it. */
export type IssuesPanelReport = Pick<OwnIssueReport, 'id' | 'text' | 'status' | 'filedAt' | 'unseen'>

/** The user's open reports about the workspace the panel was opened in, as far as they are read. */
export type IssuesPanelIssues =
  | { state: 'loading' }
  | { state: 'failed'; problem: string; onRetry: () => void }
  | { state: 'listed'; reports: IssuesPanelReport[] }

export type IssuesPanelProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The name of the workspace it was opened in, which Report names. Absent outside one. */
  about?: string
  /** Files a report from where it was opened. */
  onReport: () => void
  /** The user's open reports about the workspace it was opened in. Absent outside one, where none are listed. */
  issues?: IssuesPanelIssues
  /** A report's address, so that it can be opened in another tab. */
  issueHref: (id: string) => string
  onOpenIssue: (id: string) => void
  /** Issues' address. */
  allHref: string
  onOpenAll: () => void
}

/**
 * What the user's own menu's Issues opens where the menu is: Report issue, naming the workspace
 * it was opened in, the user's open reports about that workspace, so that one already filed is
 * seen before another is, and the way to all of them. Where no open report is about the workspace
 * it lists nothing. It starts on Report. A page of another `Dialog`, it is that dialog's page, so
 * that Report can go on to the next.
 */
export const IssuesPanel = ({ open, onOpenChange, about, onReport, issues, issueHref, onOpenIssue, allHref, onOpenAll }: IssuesPanelProps) => {
  const body = useRef<HTMLDivElement>(null)
  // Set by Try again, which goes as the list is read again: focus then goes to what replaced it,
  // unless it was taken elsewhere meanwhile.
  const retried = useRef(false)
  const state = issues?.state
  useEffect(() => {
    if (!retried.current || state === 'loading') return
    retried.current = false
    const active = document.activeElement
    const left = active === null || active === document.body || active.getAttribute('role') === 'dialog'
    if (!left) return
    // Try again once more, or the first report, or Report where none is listed.
    const target = state === 'failed'
      ? body.current?.querySelector<HTMLElement>('[role="alert"] button')
      : body.current?.querySelector<HTMLElement>('section a, section button') ?? body.current?.querySelector<HTMLElement>('button')
    target?.focus()
  }, [state])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <header className="flex items-start gap-3 p-6 pb-4">
        <Bug01Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-kumo-subtle" />
        <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
          <Dialog.Title className="text-lg font-medium text-kumo-default">Issues</Dialog.Title>
          <Dialog.Description className="text-sm text-pretty text-kumo-subtle">
            Tell this deployment’s admins what went wrong, and follow their replies.
          </Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>
      {/* Padded on both ends, so that the scroll box clips neither the first control's ring nor the last one's. */}
      <div ref={body} className="flex min-h-0 flex-col gap-5 overflow-y-auto px-6 py-1">
        <Button icon={PlusSignIcon} autoFocus onClick={onReport} className="max-w-full self-start">
          <span className="truncate">{about === undefined ? 'Report issue' : `Report an issue with ${about}`}</span>
        </Button>
        {issues?.state === 'loading' && <p role="status" className="appears-late text-sm text-kumo-subtle">Loading your open issues about this workspace…</p>}
        {issues?.state === 'failed' && (
          <div role="alert" className="flex flex-col items-start gap-2 text-sm text-kumo-danger">
            <p>{issues.problem}</p>
            <Button onClick={() => {
              retried.current = true
              issues.onRetry()
            }}>Try again</Button>
          </div>
        )}
        {issues?.state === 'listed' && issues.reports.length > 0 && (
          <div className="flex flex-col gap-2">
            <h3 className="text-sm font-medium text-kumo-default">Open issues about this workspace</h3>
            <ListGroup label="Open issues about this workspace">
              {issues.reports.map((report) => (
                <IssueReportRow key={report.id} text={report.text} filedAt={report.filedAt} unseen={report.unseen}
                  details={<Tag>{ISSUE_STATUS_NAMES[report.status]}</Tag>}
                  href={issueHref(report.id)} onOpen={() => onOpenIssue(report.id)} />
              ))}
            </ListGroup>
          </div>
        )}
      </div>
      <footer className="flex justify-end p-6">
        <LinkButton href={allHref} onClick={onOpenAll} className="inline-flex items-center gap-1 rounded-full text-sm font-medium text-kumo-default underline-offset-2 hover:underline">
          See all issues
          <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3.5" />
        </LinkButton>
      </footer>
    </Dialog>
  )
}
