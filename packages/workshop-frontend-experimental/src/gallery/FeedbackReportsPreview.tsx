import { useState } from 'react'
import type { FeedbackReportEntry, FeedbackReportGrant, OwnFeedbackReport } from '@gadgets/workshop-shared/api'
import { FeedbackGrant } from '@/blocks/FeedbackGrant'
import { FeedbackReplyBox } from '@/blocks/FeedbackReplyBox'
import { FeedbackReportRow } from '@/blocks/FeedbackReportRow'
import { FeedbackThread } from '@/blocks/FeedbackThread'
import type { FeedbackPillReport } from '@/blocks/FeedbackReportPills'
import { FEEDBACK_STATUS_NAMES } from '@/blocks/feedbackLabels'
import { ReportFeedbackDialog, type ReportDraft, type ReportFeedbackDialogProps } from '@/blocks/ReportFeedbackDialog'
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

// The reporter's earlier reports about the workspace, as the dialog's pills.
const PILLS: FeedbackPillReport[] = [
  { id: 'r-1', text: 'The quarterly chart is blank after I connect the sheet.\n\nIt worked last week.', status: 'answered', unseen: true },
  { id: 'r-2', text: 'Export to PDF cuts the last column off', status: 'withAdmin', unseen: false },
  { id: 'r-3', text: 'Typo in the legend', status: 'closed', unseen: false },
]
const LONG_PILLS: FeedbackPillReport[] = [
  { id: 'r-4', text: 'Whenever the sheet is connected a second time the gadget reloads itself over and over until the tab is closed', status: 'waitingOnReporter', unseen: true },
  { id: 'r-5', text: 'Supercalifragilisticexpialidocious-quarterly-figures-final-v2.xlsx will not open', status: 'investigating', unseen: false },
]
const MANY_PILLS: FeedbackPillReport[] = Array.from({ length: 50 }, (_, index) => ({
  id: `m-${index}`, text: `Report ${index + 1} about the quarterly chart`, status: index % 5 === 0 ? 'closed' : 'new', unseen: index % 7 === 0,
}))

type Recent = { state: 'loading' } | { state: 'failed' } | { state: 'listed'; reports: FeedbackPillReport[] }
type ReportCase = { label: string; access: ReportFeedbackDialogProps['access']; about?: string; recent?: Recent; unseen?: number; answer: (draft: ReportDraft) => { failures: string[] } }

const filed = () => ({ failures: [] })

const REPORT_CASES: Record<string, ReportCase> = {
  owner: { label: 'In a workspace of one’s own', access: { workspace: 'given', account: true }, about: 'Q3 platform review, its open chat', recent: { state: 'listed', reports: PILLS }, unseen: 2, answer: filed },
  editor: { label: 'In one the viewer can edit', access: { workspace: 'given', account: false }, about: 'Launch plan', recent: { state: 'listed', reports: [] }, answer: filed },
  viewer: { label: 'In one the viewer can only view', access: { workspace: 'unavailable', account: false }, about: 'Launch plan', recent: { state: 'listed', reports: PILLS.slice(1) }, answer: filed },
  home: { label: 'Outside a workspace', access: { workspace: 'none', account: true }, answer: filed },
  off: { label: 'No content on this deployment', access: { workspace: 'none', account: false }, about: 'Q3 platform review', recent: { state: 'listed', reports: PILLS }, answer: filed },
  long: { label: 'Pills with long text', access: { workspace: 'given', account: true }, about: 'Q3 platform review', recent: { state: 'listed', reports: LONG_PILLS }, answer: filed },
  many: { label: 'Fifty pills', access: { workspace: 'given', account: true }, about: 'Q3 platform review', recent: { state: 'listed', reports: MANY_PILLS }, answer: filed },
  loading: { label: 'Pills still read', access: { workspace: 'given', account: true }, about: 'Q3 platform review', recent: { state: 'loading' }, answer: filed },
  failed: { label: 'Pills that could not be read', access: { workspace: 'given', account: true }, about: 'Q3 platform review', recent: { state: 'failed' }, answer: filed },
  partly: {
    label: 'An image and the grant fail',
    access: { workspace: 'given', account: true },
    about: 'Q3 platform review',
    answer: (draft) => ({ failures: [...draft.images.slice(0, 1).map(({ name }) => `${name}: The image was not recognised.`), 'Access to this workspace’s content: Content access is off on this deployment.'] }),
  },
  refused: {
    label: 'The report is refused',
    access: { workspace: 'none', account: false },
    answer: () => { throw new Error('You’ve filed as many reports as a day takes. Try again tomorrow.') },
  },
}

/** Filing a feedback report: the dialog, from a workspace's more menu, the user's own menu or the Feedback page. */
export const ReportFeedbackPreview = () => {
  const { report, say } = useReport()
  const [shown, setShown] = useState<{ key: string; request: number; open: boolean }>()
  const ask = (key: string) => setShown((current) => ({ key, request: (current?.request ?? 0) + 1, open: true }))
  const chosen = shown && REPORT_CASES[shown.key]
  return (
    <>
      <Section title="WorkspaceMoreMenu (Report feedback, after its mute and before taking it out of the list)">
        <WorkspaceMoreMenu title="Q3 platform review" href="#q3" removal={{ kind: 'delete', onSelect: () => {} }} onReportFeedback={() => ask('owner')} />
      </Section>
      <Section title="ReportFeedbackDialog (the feedback, up to five images captured, picked, pasted or dropped, what admins may read of content with it, and the reporter’s earlier reports about the workspace as pills, which open in another tab while there is a draft; held while it is sent, then filed, with what did not go with it)">
        {Object.entries(REPORT_CASES).map(([key, { label }]) => <Button key={key} onClick={() => ask(key)}>{label}</Button>)}
        <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
        {shown && chosen && (
          <ReportFeedbackDialog
            key={shown.request}
            open={shown.open}
            onOpenChange={(open) => setShown((current) => current && { ...current, open })}
            access={chosen.access}
            about={chosen.about}
            unseen={chosen.unseen}
            recent={chosen.recent?.state === 'listed'
              ? { ...chosen.recent, hrefOf: (id) => `#${id}`, onOpen: (id) => say(`opened ${id}`) }
              : chosen.recent}
            onSubmit={(draft) => later(() => {
              const answer = chosen.answer(draft)
              say(`filed “${draft.text}” with ${draft.images.length} images${draft.allWorkspaces ? ' and all workspaces' : ''}`)
              return answer
            })}
            onOpenFeedback={() => say('opened Feedback')}
            feedbackHref="#my-feedback"
          />
        )}
      </Section>
    </>
  )
}

const HOUR = 3_600_000
const at = (hoursAgo: number) => new Date(Date.UTC(2026, 11, 4, 12) - hoursAgo * HOUR)

/** A report as its reporter reads it, with a thread: the admins' reply, the reporter's, and a change of status. */
export const PREVIEW_OWN_REPORT: OwnFeedbackReport & { entries: FeedbackReportEntry[] } = {
  id: 'r-1',
  text: 'The quarterly chart is blank after I connect the sheet.\n\nIt worked last week; now the gadget shows an empty frame.',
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

const PREVIEW_LIST: (Pick<OwnFeedbackReport, 'id' | 'text' | 'status' | 'filedAt' | 'unseen'>)[] = [
  PREVIEW_OWN_REPORT,
  { id: 'r-2', text: 'Report feedback doesn’t open on my phone', status: 'withAdmin', filedAt: at(80), unseen: false },
  { id: 'r-3', text: 'Typo on the sign-in page', status: 'closed', filedAt: at(400), unseen: false },
]

const GRANTS: { label: string; grant: FeedbackReportGrant; canGive?: boolean }[] = [
  { label: 'A workspace’s, live', grant: { id: 'g-1', scope: 'workspace', expiresAt: new Date(Date.now() + 40 * HOUR) } },
  { label: 'All my workspaces, live', grant: { id: 'g-2', scope: 'account', expiresAt: new Date(Date.now() + 70 * HOUR) } },
  { label: 'Ended, which can be given again', grant: { id: 'g-3', scope: 'workspace', expiresAt: new Date(Date.now() + 10 * HOUR), endedAt: at(1) }, canGive: true },
  { label: 'Expired', grant: { id: 'g-4', scope: 'workspace', expiresAt: at(3) } },
]

const readNoImage = () => Promise.reject(new Error('The preview has no images.'))

/** Feedback's parts: a report's row, its thread with the reply box, and the grant given with it. */
export const MyFeedbackPreview = () => {
  const { report, say } = useReport()
  const [open, setOpen] = useState('r-1')
  return (
    <>
      <Section title="FeedbackReportRow (a report’s first line, which opens it, a dot while a reply waits unseen, then where it stands and when it was filed)">
        <div className="w-full max-w-md">
          <ListGroup label="Your feedback reports">
            {PREVIEW_LIST.map((row) => (
              <FeedbackReportRow key={row.id} text={row.text} filedAt={row.filedAt} unseen={row.unseen} current={row.id === open} href={`#${row.id}`}
                details={<Tag>{FEEDBACK_STATUS_NAMES[row.status]}</Tag>}
                onOpen={() => setOpen(row.id)} />
            ))}
          </ListGroup>
        </div>
      </Section>
      <Section title="FeedbackThread (what the reporter wrote and the thread, oldest first: an admin’s reply, the reporter’s own, a bare change of status; the reply box under it)">
        <div className="w-full max-w-2xl">
          <FeedbackThread report={PREVIEW_OWN_REPORT} entries={PREVIEW_OWN_REPORT.entries} readImage={readNoImage}>
            <FeedbackReplyBox closed={false} onReply={(text) => later(() => { say(`replied “${text}”`); return true })} />
          </FeedbackThread>
        </div>
      </Section>
      <Section title="FeedbackReplyBox, closed (a closed report takes no reply, and says so)">
        <div className="w-full max-w-2xl"><FeedbackReplyBox closed onReply={async () => false} /></div>
      </Section>
      <Section title="FeedbackGrant (what a grant covers and until when, with Renew and End access while it is live; one ended can be given again)">
        {GRANTS.map(({ label, grant, canGive }) => (
          <div key={label} className="flex w-full max-w-md flex-col gap-1">
            <span className="text-sm text-kumo-subtle">{label}</span>
            <FeedbackGrant grant={grant} canGive={canGive} onChange={(change) => later(() => { say(`${change} ${grant.id}`); return true })} />
          </div>
        ))}
        <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
      </Section>
    </>
  )
}
