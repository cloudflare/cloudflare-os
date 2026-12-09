import { useState } from 'react'
import type { IssueReportEntry, IssueReportGrant, OwnIssueReport } from '@gadgets/workshop-shared/api'
import { IssueGrant } from '@/blocks/IssueGrant'
import { IssuesPanel, type IssuesPanelIssues } from '@/blocks/IssuesPanel'
import { IssueReplyBox } from '@/blocks/IssueReplyBox'
import { IssueReportRow } from '@/blocks/IssueReportRow'
import { IssueThread } from '@/blocks/IssueThread'
import { ISSUE_PRIORITY_NAMES, ISSUE_STATUS_NAMES } from '@/blocks/issueLabels'
import { ReportIssueDialog, type ReportDraft, type ReportIssueDialogProps } from '@/blocks/ReportIssueDialog'
import { WorkspaceMoreMenu } from '@/blocks/WorkspaceMoreMenu'
import { Button, ListGroup, Tag } from '@gadgets/ui'
import { useReport } from './previewState'
import { Section } from './Section'

const later = <T,>(value: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => {
  try {
    resolve(value())
  } catch (error) {
    reject(error)
  }
}, 900))

type ReportCase = { label: string; offers: ReportIssueDialogProps['offers']; about?: string; answer: (draft: ReportDraft) => { failures: string[] } }

const REPORT_CASES: Record<string, ReportCase> = {
  owner: { label: 'In a workspace of one’s own', offers: { workspace: true, account: true }, about: 'Q3 platform review, its open chat', answer: () => ({ failures: [] }) },
  shared: { label: 'In one shared with the viewer', offers: { workspace: false, account: false }, about: 'Launch plan', answer: () => ({ failures: [] }) },
  home: { label: 'Outside a workspace', offers: { workspace: false, account: true }, answer: () => ({ failures: [] }) },
  partly: {
    label: 'An image and the grant fail',
    offers: { workspace: true, account: true },
    answer: (draft) => ({ failures: [...draft.images.slice(0, 1).map(({ name }) => `${name}: The image was not recognised.`), 'Access to this workspace’s content: Content access is off on this deployment.'] }),
  },
  refused: {
    label: 'The report is refused',
    offers: { workspace: false, account: false },
    answer: () => { throw new Error('You’ve filed as many reports as a day takes. Try again tomorrow.') },
  },
}

/** Filing an issue report: the dialog, from a workspace's more menu or the Issues page. */
export const ReportIssuePreview = () => {
  const { report, say } = useReport()
  const [shown, setShown] = useState<{ key: string; request: number; open: boolean }>()
  const ask = (key: string) => setShown((current) => ({ key, request: (current?.request ?? 0) + 1, open: true }))
  const chosen = shown && REPORT_CASES[shown.key]
  return (
    <>
      <Section title="WorkspaceMoreMenu (Report issue, between the workspace’s links and taking it out of the list)">
        <WorkspaceMoreMenu title="Q3 platform review" href="#q3" removal={{ kind: 'delete', onSelect: () => {} }} onReportIssue={() => ask('owner')} />
      </Section>
      <Section title="ReportIssueDialog (what went wrong, a priority, up to five images captured, picked, pasted or dropped, and the content access given with it where the viewer may give one; held while it is sent, then filed, with what did not go with it)">
        {Object.entries(REPORT_CASES).map(([key, { label }]) => <Button key={key} onClick={() => ask(key)}>{label}</Button>)}
        <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
        {shown && chosen && (
          <ReportIssueDialog
            key={shown.request}
            open={shown.open}
            onOpenChange={(open) => setShown((current) => current && { ...current, open })}
            offers={chosen.offers}
            about={chosen.about}
            onSubmit={(draft) => later(() => {
              const answer = chosen.answer(draft)
              say(`filed “${draft.text}” at ${draft.priority} priority, with ${draft.images.length} images and ${draft.access}`)
              return answer
            })}
            onOpenMyIssues={() => say('opened Issues')}
            myIssuesHref="#my-issues"
          />
        )}
      </Section>
    </>
  )
}

const HOUR = 3_600_000
const at = (hoursAgo: number) => new Date(Date.UTC(2026, 11, 4, 12) - hoursAgo * HOUR)

/** A report as its reporter reads it, with a thread: the admins' reply, the reporter's, and a change of status. */
export const PREVIEW_OWN_REPORT: OwnIssueReport & { entries: IssueReportEntry[] } = {
  id: 'r-1',
  text: 'The quarterly chart is blank after I connect the sheet.\n\nIt worked last week; now the gadget shows an empty frame.',
  priority: 'high',
  status: 'answered',
  filedAt: at(30),
  reporter: { id: 'rita', name: 'Rita Reporter' },
  context: { workspaceId: 'ws-1', chatId: 4 },
  images: [],
  unseen: true,
  grant: { id: 'grant-1', scope: 'workspace', expiresAt: new Date(Date.now() + 40 * HOUR) },
  entries: [
    { id: 'e-1', at: at(20), author: { name: 'Grace Admin' }, visibility: 'public', via: 'api', text: 'Thanks. Which sheet did you connect, the one in the Finance drive?' },
    { id: 'e-2', at: at(18), author: { id: 'rita', name: 'Rita Reporter' }, visibility: 'public', text: 'Yes, “Q3 numbers”.' },
    { id: 'e-3', at: at(2), author: { name: 'Grace Admin' }, visibility: 'public', via: 'cli', text: '', status: 'answered' },
  ],
}

const PREVIEW_LIST: (Pick<OwnIssueReport, 'id' | 'text' | 'status' | 'priority' | 'filedAt' | 'unseen'>)[] = [
  PREVIEW_OWN_REPORT,
  { id: 'r-2', text: 'Report issue doesn’t open on my phone', status: 'withAdmin', priority: 'medium', filedAt: at(80), unseen: false },
  { id: 'r-3', text: 'Typo on the sign-in page', status: 'closed', priority: 'low', filedAt: at(400), unseen: false },
]

type PanelCase = { label: string; about?: string; issues?: IssuesPanelIssues }

const PANEL_CASES: Record<string, PanelCase> = {
  workspace: { label: 'In a workspace', about: 'Q3 platform review', issues: { state: 'listed', reports: PREVIEW_LIST.filter(({ status }) => status !== 'closed') } },
  home: { label: 'Outside a workspace' },
  empty: { label: 'Nothing open about the workspace', about: 'Launch plan', issues: { state: 'listed', reports: [] } },
  loading: { label: 'Still reading', about: 'Launch plan', issues: { state: 'loading' } },
  failed: { label: 'The read failed', about: 'Launch plan', issues: { state: 'failed', problem: 'Couldn’t load your issue reports: The connection was lost.', onRetry: () => {} } },
}

/** The Issues panel, from the user's own menu: Report issue, naming the workspace, and the open reports about it. */
export const IssuesPanelPreview = () => {
  const { report, say } = useReport()
  const [shown, setShown] = useState<{ key: string; open: boolean }>()
  const chosen = shown && PANEL_CASES[shown.key]
  const close = (said: string) => {
    say(said)
    setShown((current) => current && { ...current, open: false })
  }
  return (
    <Section title="IssuesPanel (Report issue, about the workspace it was opened in, the user’s open reports about it, which head off a second report of the same thing, and the way to all of them; outside a workspace no list)">
      {Object.entries(PANEL_CASES).map(([key, { label }]) => <Button key={key} onClick={() => setShown({ key, open: true })}>{label}</Button>)}
      <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
      {shown && chosen && (
        <IssuesPanel
          open={shown.open}
          onOpenChange={(open) => setShown((current) => current && { ...current, open })}
          about={chosen.about}
          issues={chosen.issues && (chosen.issues.state === 'failed' ? { ...chosen.issues, onRetry: () => say('read the list again') } : chosen.issues)}
          onReport={() => close('opened Report issue')}
          issueHref={(id) => `#${id}`}
          onOpenIssue={(id) => close(`opened ${id}`)}
          allHref="#my-issues"
          onOpenAll={() => close('opened Issues')}
        />
      )}
    </Section>
  )
}

const GRANTS: { label: string; grant: IssueReportGrant; canGive?: boolean }[] = [
  { label: 'A workspace’s, live', grant: { id: 'g-1', scope: 'workspace', expiresAt: new Date(Date.now() + 40 * HOUR) } },
  { label: 'All my workspaces, live', grant: { id: 'g-2', scope: 'account', expiresAt: new Date(Date.now() + 70 * HOUR) } },
  { label: 'Ended, which can be given again', grant: { id: 'g-3', scope: 'workspace', expiresAt: new Date(Date.now() + 10 * HOUR), endedAt: at(1) }, canGive: true },
  { label: 'Expired', grant: { id: 'g-4', scope: 'workspace', expiresAt: at(3) } },
]

const readNoImage = () => Promise.reject(new Error('The preview has no images.'))

/** Issues' parts: a report's row, its thread with the reply box, and the grant given with it. */
export const MyIssuesPreview = () => {
  const { report, say } = useReport()
  const [open, setOpen] = useState('r-1')
  return (
    <>
      <Section title="IssueReportRow (a report’s first line, which opens it, a dot while a reply waits unseen, then where it stands and when it was filed)">
        <div className="w-full max-w-md">
          <ListGroup label="Your issue reports">
            {PREVIEW_LIST.map((row) => (
              <IssueReportRow key={row.id} text={row.text} filedAt={row.filedAt} unseen={row.unseen} current={row.id === open} href={`#${row.id}`}
                details={<><Tag>{ISSUE_STATUS_NAMES[row.status]}</Tag><span>{ISSUE_PRIORITY_NAMES[row.priority]} priority</span></>}
                onOpen={() => setOpen(row.id)} />
            ))}
          </ListGroup>
        </div>
      </Section>
      <Section title="IssueThread (what the reporter wrote and the thread, oldest first: an admin’s reply, the reporter’s own, a bare change of status; the reply box under it)">
        <div className="w-full max-w-2xl">
          <IssueThread report={PREVIEW_OWN_REPORT} entries={PREVIEW_OWN_REPORT.entries} readImage={readNoImage}>
            <IssueReplyBox closed={false} onReply={(text) => later(() => { say(`replied “${text}”`); return true })} />
          </IssueThread>
        </div>
      </Section>
      <Section title="IssueReplyBox, closed (a closed report takes no reply, and says so)">
        <div className="w-full max-w-2xl"><IssueReplyBox closed onReply={async () => false} /></div>
      </Section>
      <Section title="IssueGrant (what a grant covers and until when, with Renew and End access while it is live; one ended can be given again)">
        {GRANTS.map(({ label, grant, canGive }) => (
          <div key={label} className="flex w-full max-w-md flex-col gap-1">
            <span className="text-sm text-kumo-subtle">{label}</span>
            <IssueGrant grant={grant} canGive={canGive} onChange={(change) => later(() => { say(`${change} ${grant.id}`); return true })} />
          </div>
        ))}
        <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
      </Section>
    </>
  )
}
