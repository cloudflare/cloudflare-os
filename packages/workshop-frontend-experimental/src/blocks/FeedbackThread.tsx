import type { ReactNode } from 'react'
import type { FeedbackReport, FeedbackReportEntry } from '@gadgets/workshop-shared/api'
import { Tag, formatActivity } from '@gadgets/ui'
import { FeedbackImages } from './FeedbackImages'
import { ADMIN_FEEDBACK_STATUS_NAMES, ASSIGNMENT_LINES, entryAuthorLabel, FEEDBACK_STATUS_NAMES } from './feedbackLabels'

const When = ({ at }: { at: Date }) => (
  <time dateTime={at.toISOString()} title={at.toLocaleString()} className="text-sm text-kumo-subtle">{formatActivity(at)}</time>
)

// One entry of the thread, by its author's name alone, as an admin's carries no id where the
// reporter reads it. An entry is an admin's when it says how their call reached the deployment;
// one made through the admin connection is named as the agent's, and the workspace it came from is
// shown to the admins alone. One with no text is a quiet line: a change of assignee, which the admins alone read, or of
// status. One that is neither is of a kind this client does not know, and is not shown.
const Entry = ({ entry, forAdmins }: { entry: FeedbackReportEntry; forAdmins: boolean }) => {
  const statusNames = forAdmins ? ADMIN_FEEDBACK_STATUS_NAMES : FEEDBACK_STATUS_NAMES
  const viaCli = forAdmins && entry.via === 'cli' && <span className="text-sm text-kumo-subtle">via the CLI</span>
  const author = entryAuthorLabel(entry)
  const origin = forAdmins && entry.agent !== undefined && (
    <span className="text-sm text-kumo-subtle">
      from workspace <span className="font-mono wrap-anywhere">{entry.agent.workspaceId}</span>
    </span>
  )
  if (entry.text === '') {
    const did = entry.assignment !== undefined
      ? forAdmins && ASSIGNMENT_LINES[entry.assignment]
      : entry.status !== undefined && `set the status to ${statusNames[entry.status]}`
    if (!did) return null
    return (
      <li className="flex flex-wrap items-baseline gap-x-2 px-5 text-sm text-kumo-subtle">
        <span>{author}{entry.via === 'gatekeeper' ? ',' : ''} {did}</span>
        {forAdmins && entry.assignment === undefined && entry.visibility === 'admins' && <span>(not shown to the reporter)</span>}
        {viaCli}
        {origin}
        <When at={entry.at} />
      </li>
    )
  }
  const adminsOnly = entry.visibility === 'admins'
  return (
    <li className={adminsOnly ? 'rounded-2xl bg-kumo-tint p-4 ring-1 ring-kumo-line ring-inset' : 'rounded-2xl bg-kumo-base p-4 ring-1 ring-kumo-line'}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-kumo-default">{author}</span>
        {entry.via !== undefined && <Tag>Admin</Tag>}
        {adminsOnly && <Tag>Admins only</Tag>}
        {viaCli}
        {origin}
        <When at={entry.at} />
      </div>
      <p className="mt-1 text-base whitespace-pre-wrap wrap-anywhere text-kumo-default">{entry.text}</p>
      {entry.status !== undefined && <p className="mt-2 text-sm text-kumo-subtle">Status: {statusNames[entry.status]}</p>}
    </li>
  )
}

/**
 * One feedback report as a conversation: what its reporter wrote, the images they sent, and the
 * thread's entries, oldest first, each as plain text. What the reader writes with is passed as
 * children, beneath the thread.
 *
 * Read by the admins (`forAdmins`), an entry for admins alone is marked and set apart, an admin's
 * entry made through the CLI says so, an agent's says which workspace it came from, a status is named as the admins read it, and two kinds of
 * line the reporter never receives are shown: a change of assignee, and a change of status that
 * leaves what the reporter reads as it was, which says so.
 */
export const FeedbackThread = ({ report, entries, readImage, forAdmins = false, children }: {
  report: FeedbackReport
  entries: FeedbackReportEntry[]
  /** Reads the bytes of one of the report's images, by its id. */
  readImage: (imageId: string) => Promise<ReadableStream<Uint8Array>>
  forAdmins?: boolean
  children?: ReactNode
}) => (
  <div className="flex flex-col gap-4">
    <section aria-label="Report" className="flex flex-col gap-3 px-5">
      <p className="text-base whitespace-pre-wrap wrap-anywhere text-kumo-default">{report.text}</p>
      <p className="text-sm text-kumo-subtle">
        Filed by {report.reporter.name} <When at={report.filedAt} />
        {report.context.workspaceId === undefined ? ', outside a workspace' : ', in a workspace'}
      </p>
      {/* Keyed by the report, so that one report's images are let go of when another is shown. */}
      <FeedbackImages key={report.id} images={report.images} read={readImage} />
    </section>
    {entries.length === 0
      ? <p className="px-5 text-sm text-kumo-subtle">Nobody has replied yet.</p>
      : <ol aria-label="Thread" className="flex flex-col gap-3">{entries.map((entry) => <Entry key={entry.id} entry={entry} forAdmins={forAdmins} />)}</ol>}
    {children}
  </div>
)
