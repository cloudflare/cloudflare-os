import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ArrowRight01Icon } from '@/components/icons'
import type { AdminAccessRecord, AdminAuditRecord, AdminGrantRecord, AdminSettingChange, AdminUserAccessRecord, AdminWriteRecord } from '@gadgets/workshop-shared/api'
import { Tag } from '@gadgets/ui'
import { targetUserOf, type AuditFilter } from './auditFilter'
import { ACCESS_LEVEL_NAMES, agentOf, changeName, excerptLabel, EXPOSURE_NAMES, KIND_NAMES, openedForName, REFUSAL_NAMES, VIA_NAMES } from './auditText'
import { AuditValue } from './AuditValue'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })

// One thing said of the record, under what it is: beside it where there is room.
const Detail = ({ term, children }: { term: string; children: ReactNode }) => (
  <div className="grid gap-x-4 gap-y-0.5 @md:grid-cols-[8rem_minmax(0,1fr)]">
    <dt className="text-sm text-kumo-subtle">{term}</dt>
    <dd className="min-w-0 text-sm wrap-anywhere text-kumo-default">{children}</dd>
  </div>
)

// A name, or a workspace, that narrows the log to it when chosen: underlined faintly, as a link
// is, since it is in what is said rather than among the row's buttons.
const NarrowTo = ({ label, onSelect, children }: { label: string; onSelect: () => void; children: ReactNode }) => (
  <button
    type="button"
    aria-label={label}
    onClick={onSelect}
    className="cursor-pointer text-left wrap-anywhere underline decoration-kumo-line underline-offset-2 hover:decoration-current"
  >
    {children}
  </button>
)

const SettingChanges = ({ changes }: { changes: AdminSettingChange[] }) => (
  <ul className="flex flex-col gap-4">
    {changes.map((change, index) => (
      <li key={index} className="flex flex-col gap-1.5">
        <p className="font-mono text-sm wrap-anywhere text-kumo-default">{changeName(change)}</p>
        <div className="grid gap-3 @md:grid-cols-2">
          {(['before', 'after'] as const).map((side) => (
            <div key={side} className="flex min-w-0 flex-col gap-0.5 rounded-xl bg-kumo-base p-3 ring-1 ring-kumo-line">
              <p className="text-sm text-kumo-subtle">{side === 'before' ? 'Before' : 'After'}</p>
              <AuditValue value={change[side]} label={`${changeName(change)}, ${side}`} />
            </div>
          ))}
        </div>
        {change.excerpt && <p className="text-sm text-kumo-subtle">{excerptLabel(change.excerpt)}</p>}
      </li>
    ))}
  </ul>
)

// An id, which only wraps where it has to.
const Id = ({ children }: { children: string }) => <span className="font-mono break-all">{children}</span>

// A call's or a write's reason and arguments, and a call's level, which a write has none of. What a
// workspace's view was opened for is said only when that is not metadata, and its grant only when
// the call ran under one.
const CallDetails = ({ record }: { record: AdminAccessRecord | AdminUserAccessRecord | AdminWriteRecord }) => {
  const args = Object.entries(record.args)
  const openedFor = record.kind === 'workspace' ? openedForName(record.requested) : undefined
  return (
    <>
      <Detail term="Reason">{record.reason}</Detail>
      {openedFor !== undefined && <Detail term="Opened for">{openedFor}</Detail>}
      {record.kind !== 'write' && (
        <Detail term="Access">
          {ACCESS_LEVEL_NAMES[record.access]}
          {record.refused && `, refused: ${REFUSAL_NAMES[record.refused]}`}
        </Detail>
      )}
      {record.kind === 'workspace' && record.grantId && <Detail term="Under grant"><Id>{record.grantId}</Id></Detail>}
      {args.length > 0 && (
        <Detail term="Arguments">
          <span className="font-mono">{args.map(([name, value]) => `${name}: ${String(value)}`).join(' · ')}</span>
        </Detail>
      )}
    </>
  )
}

// One step of a request to read a workspace's content without its owner: the request, its denial,
// its approval, or the early end of the grant it gave.
const GrantDetails = ({ record }: { record: AdminGrantRecord }) => (
  <>
    <Detail term="Request"><Id>{record.requestId}</Id></Detail>
    {record.transfer && (
      <>
        <Detail term="New owner">{record.transfer.newOwner}</Detail>
        {/* What the request asks for: a step's record does not say the workspace changed hands. */}
        <Detail term="Previous owner">
          {record.transfer.keepPreviousOwner ? 'To stay as a collaborator who can edit' : 'To lose access'}
        </Detail>
      </>
    )}
    <Detail term="Reason">{record.reason}</Detail>
    {record.requestedBy !== record.admin && <Detail term="Requested by">{record.requestedBy}</Detail>}
    {/* The id the reads made under the grant carry (see "Under grant" on an access record). */}
    {record.grantId && <Detail term="Grant"><Id>{record.grantId}</Id></Detail>}
    {record.replacedGrantId && <Detail term="Ended grant"><Id>{record.replacedGrantId}</Id></Detail>}
    {record.endReason && <Detail term="Reason for ending">{record.endReason}</Detail>}
  </>
)

// What a call into a workspace exposed. The log returns each record as it is stored, so `exposed`
// can be absent or a value the API does not name, and then nothing is said. Only a content read's
// is coloured, so that content reads stand out.
const ExposureTag = ({ exposed }: { exposed: string | undefined }) => {
  if (exposed === undefined || !Object.hasOwn(EXPOSURE_NAMES, exposed)) return null
  return <Tag className={exposed === 'content' ? 'border-kumo-warning text-kumo-warning' : undefined}>{EXPOSURE_NAMES[exposed as keyof typeof EXPOSURE_NAMES]}</Tag>
}

export type AuditRecordRowProps = {
  record: AdminAuditRecord
  /** For a request still pending, the way to approve or deny it, at the end of its details. */
  decision?: ReactNode
  /** Narrows the log further, by what was chosen in the record's details. */
  onFilterBy: (filter: AuditFilter) => void
}

/**
 * One record of the audit log, on a line of its own: what was called and the kind of record, a
 * refused call marked as one, then who called it and when, and whom it reached. It opens to the
 * rest beneath it: the admin, the user reached and the workspace, each of which narrows the log to
 * it, how the call came, and a setting change's values before and after, or a call's reason, level
 * and arguments, or a write's workspace, reason and arguments, or a grant step's workspace, request,
 * reason and what the step adds. A call into a workspace is tagged with what it exposed, a
 * write asked for through the admin connection as the connection's, its details naming the
 * workspace that holds it, and a request still pending as one, its details ending with
 * `decision`. Ported from main's Audit tab, which drew it as a table's row.
 */
export const AuditRecordRow = ({ record, decision, onFilterBy }: AuditRecordRowProps) => {
  const [open, setOpen] = useState(false)
  const id = useId()
  const pending = decision !== undefined
  // A decision's buttons go once the log loads again without the request pending, and focus they
  // held goes with them: it comes back to the row's toggle, which stays.
  const toggle = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!pending && open && document.activeElement === document.body) toggle.current?.focus()
  }, [pending, open])
  const time = TIME.format(record.at)
  const target = targetUserOf(record)
  const agent = agentOf(record)
  const reached = record.kind === 'setting' ? 'Deployment-wide' : target ? `Reached ${target}` : 'Reached someone unknown'

  return (
    <li className="@container border-t border-kumo-line first:border-t-0">
      <button
        ref={toggle}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((shown) => !shown)}
        className="group flex w-full cursor-pointer items-start gap-3 py-3 text-left"
      >
        {/* On the first line's middle, however many lines there are. */}
        <span className="flex h-[1lh] items-center text-kumo-subtle group-hover:text-kumo-default">
          <ArrowRight01Icon aria-hidden="true" weight="bold" className={`size-3 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 font-mono text-sm wrap-anywhere text-kumo-default">{record.method}</span>
            {/* A step of a transfer is a grant record that gives no access to content. */}
            <Tag>{record.kind !== 'grant' ? KIND_NAMES[record.kind] : record.transfer ? 'Ownership transfer' : 'Content grant'}</Tag>
            {record.kind === 'workspace' && <ExposureTag exposed={record.exposed} />}
            {pending && <Tag className="border-kumo-info text-kumo-info">Pending</Tag>}
            {agent && <Tag>Admin connection</Tag>}
            {(record.kind === 'workspace' || record.kind === 'user') && record.refused && <Tag className="border-kumo-warning text-kumo-warning">Refused</Tag>}
          </span>
          <span className="text-sm wrap-anywhere text-kumo-subtle">
            {record.admin} · <time dateTime={record.at.toISOString()}>{time}</time> · {reached}
          </span>
        </span>
      </button>
      {open && (
        <div id={id} className="flex flex-col gap-4 pb-4 ps-6">
          <dl className="flex flex-col gap-2">
            <Detail term="Admin">
              <NarrowTo label={`Show only ${record.admin}’s activity`} onSelect={() => onFilterBy({ admin: record.admin })}>{record.admin}</NarrowTo>
            </Detail>
            {(record.kind === 'workspace' || record.kind === 'write' || record.kind === 'grant') && (
              <Detail term="Workspace">
                <NarrowTo label={`Show only calls into ${record.workspaceTitle || record.workspaceId}`} onSelect={() => onFilterBy({ workspace: record.workspaceId })}>
                  {record.workspaceTitle || 'Untitled'}
                </NarrowTo>
                <span className="block font-mono text-kumo-subtle">{record.workspaceId}</span>
              </Detail>
            )}
            {record.kind !== 'setting' && (
              <Detail term={record.kind === 'user' ? 'Account' : 'Owner'}>
                {target
                  ? <NarrowTo label={`Show only calls that reached ${target}`} onSelect={() => onFilterBy({ owner: target })}>{target}</NarrowTo>
                  : 'Unknown'}
              </Detail>
            )}
            {record.kind === 'grant' ? <GrantDetails record={record} /> : record.kind !== 'setting' && <CallDetails record={record} />}
            <Detail term="Via">{VIA_NAMES[record.via]}</Detail>
            {/* Not a way to narrow the log: its workspace is the one a call went into. */}
            {agent && <Detail term="Source workspace"><Id>{agent.workspaceId}</Id></Detail>}
          </dl>
          {record.kind === 'setting' && <SettingChanges changes={record.changes} />}
          {decision}
        </div>
      )}
    </li>
  )
}
