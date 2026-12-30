import { useEffect, useRef, useState } from 'react'
import type { AdminFeedbackReport, AdminUserRecord, AdminWorkspaceRecord } from '@gadgets/workshop-shared/api'
import { ArrowLeft01Icon } from '@/components/icons'
import { Button, SettingsCard } from '@gadgets/ui'
import { useHeldAdmin, type AdminCapability } from './AdminContext'
import { useAdminSummary } from './AdminSummary'
import { DirectoryListing, type DirectoryList } from './directory/DirectoryListing'
import { targetLabel } from './directory/directoryText'
import { reasonKey, targetKey, type InspectTarget } from './directory/inspectTarget'
import { ReasonDialog } from './directory/ReasonDialog'
import { useDirectoryPages, type ReadDirectoryPage } from './directory/useDirectoryPages'
import { reportIsAbout, useOpenedFromReport } from './directory/useOpenedFromReport'
import { UserInspection } from './directory/UserInspection'
import { WorkspaceInspection } from './directory/WorkspaceInspection'

export type { DirectoryList }

export type AdminDirectoryProps = {
  /** Which listing shows, from the address. */
  list: DirectoryList
  onListChange: (list: DirectoryList) => void
  /** The account or workspace that is open, from the address. With none the listing shows. */
  target?: InspectTarget
  /** Opens an account or a workspace, or with none goes back to the listing. */
  onOpen: (target: InspectTarget | undefined) => void
  /** A target's address, so that it can be opened in another tab. */
  targetHref?: (target: InspectTarget) => string
  /** The reason given for each target already opened in this visit, by `reasonKey()`, which the report it was opened from is part of. The caller keeps them. */
  reasons: ReadonlyMap<string, string>
  onReason: (target: InspectTarget, reason: string) => void
  /**
   * The feedback report the target was opened from, by its id, from the address: its reason
   * starts from the report's id, and the report's grant lets its workspace's chats be read.
   */
  reportId?: string
  /** That report, where whoever renders this has it, so that it is not read again. */
  knownReport?: AdminFeedbackReport
  /** Goes to the Audit log narrowed to a workspace, and that address. */
  onShowWorkspaceAudit?: (workspaceId: string) => void
  workspaceAuditHref?: (workspaceId: string) => string
}

// How long what is typed in the search stands before the listings are narrowed to it.
const SEARCH_SETTLES = 250

const readPeople: ReadDirectoryPage<AdminUserRecord> = (admin, options) =>
  admin.listUsers(options).then(({ users, nextCursor }) => ({ rows: users, nextCursor }))

const readWorkspaces: ReadDirectoryPage<AdminWorkspaceRecord> = (admin, options) =>
  admin.listWorkspaces(options).then(({ workspaces, nextCursor }) => ({ rows: workspaces, nextCursor }))

const DirectoryParts = ({
  admin, paused, list, onListChange, target, onOpen, targetHref, reasons, onReason, reportId, knownReport, onShowWorkspaceAudit, workspaceAuditHref,
}: AdminDirectoryProps & { admin: AdminCapability; paused: boolean }) => {
  const { summary: { settings }, refresh } = useAdminSummary()
  const [search, setSearch] = useState('')
  // What the listings are narrowed to: what is typed, once it has stood for a moment.
  const [query, setQuery] = useState('')
  useEffect(() => {
    const settled = setTimeout(() => setQuery(search.trim()), SEARCH_SETTLES)
    return () => clearTimeout(settled)
  }, [search])

  // Read here rather than by what draws them, so that a listing is as it was left on the way
  // back from an account or a workspace.
  const listed = target === undefined
  // Nothing is searched for between connections: the next one's capability reads what shows again.
  const people = useDirectoryPages(admin, readPeople, query, listed && list === 'people' && !paused)
  const workspaces = useDirectoryPages(admin, readWorkspaces, query, listed && list === 'workspaces' && !paused)

  // What each account and workspace opened from here was called where it was opened, by
  // `targetKey()`: what its reason is asked by, and what heads it until it says its own name.
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  // The reason the one that was open was opened for, for the one opened from it, which is most
  // often looked into for the same reason.
  const [carried, setCarried] = useState<{ key: string; reason: string }>()

  const key = target && targetKey(target)
  const reason = target === undefined ? undefined : reasons.get(reasonKey(target, reportId))
  const opened = reason !== undefined
  // A report is a way into what it is about alone, whatever else an address puts it beside.
  const openedFrom = useOpenedFromReport(admin, target && reportId, knownReport, paused)
  const report = target && openedFrom.report && reportIsAbout(openedFrom.report, target) ? openedFrom.report : undefined

  const open = (next: InspectTarget, name?: string) => {
    const nextKey = targetKey(next)
    if (name !== undefined) setNames((known) => new Map(known).set(nextKey, name))
    if (reason !== undefined) setCarried({ key: nextKey, reason })
    onOpen(next)
  }

  // Back from an account or a workspace, its row takes focus, or the listing where it is not there.
  const listing = useRef<HTMLDivElement>(null)
  const closedFrom = useRef<string>(undefined)
  useEffect(() => {
    if (key !== undefined) {
      closedFrom.current = key
      return
    }
    const closed = closedFrom.current
    closedFrom.current = undefined
    if (closed === undefined) return
    ;(listing.current?.querySelector<HTMLElement>(`[data-target="${CSS.escape(closed)}"]`) ?? listing.current)?.focus()
  }, [key])
  // Into one, its way back takes focus, as the row or the dialog that opened it is gone.
  const wayBack = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (opened && (document.activeElement === null || document.activeElement === document.body)) wayBack.current?.querySelector('button')?.focus()
  }, [opened, key])

  if (target === undefined || key === undefined) {
    return (
      <DirectoryListing
        list={list}
        onListChange={onListChange}
        search={search}
        onSearchChange={setSearch}
        searching={query !== ''}
        people={people}
        workspaces={workspaces}
        listing={listing}
        onOpen={open}
        targetHref={targetHref}
      />
    )
  }

  const name = names.get(key)
  const label = targetLabel(target, name)
  const id = 'user' in target ? target.user : target.workspace
  return (
    <div className="flex flex-col gap-6">
      <div ref={wayBack} className="px-3">
        <Button variant="ghost" icon={ArrowLeft01Icon} onClick={() => onOpen(undefined)}>{'user' in target ? 'People' : 'Workspaces'}</Button>
      </div>
      {openedFrom.failure !== undefined && (
        // It can still be looked into, but not yet for the report, whose grant may be the only one to read under.
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-sm text-kumo-subtle">
          Couldn’t read the feedback report this was opened from: {openedFrom.failure}
          <Button variant="ghost" onClick={openedFrom.retry}>Try again</Button>
          {/*
            The report goes from the address too, so that the reason then given is for looking
            into it without the report, and is never the one a grant found later is read under.
          */}
          {reason === undefined && <Button variant="ghost" onClick={() => onOpen(target)}>Go on without it</Button>}
        </p>
      )}
      {reason === undefined && (
        <SettingsCard>
          <p className="py-4 wrap-anywhere text-kumo-subtle">Opening {label} takes a reason, which the audit log keeps.</p>
        </SettingsCard>
      )}
      {/*
        Asked once the report it was opened from is read, which the reason starts from, and not
        while it could not be: the choice to go on without it is made before the question, which
        nothing behind it can be reached past. Keyed by what it asks about, so that a reason
        written for one is never given for another.
      */}
      {reason === undefined && openedFrom.settled && openedFrom.failure === undefined && (
        <ReasonDialog
          key={key}
          title={`Why are you opening ${label}?`}
          description={(
            <>
              Your reason is kept in the audit log with everything you open here.
              {/* What the log will name it by, where the question names it otherwise. */}
              {id !== label && <span className="mt-1 block font-mono break-all">{id}</span>}
            </>
          )}
          // By the report's id, and not its reporter's words: a reason is kept in the audit log
          // with every record made under it, for as long as the log keeps them.
          initialReason={report ? `Feedback report ${report.id}` : carried?.key === key ? carried.reason : undefined}
          confirmLabel="Open"
          onConfirm={(given) => onReason(target, given)}
          onCancel={() => onOpen(undefined)}
        />
      )}
      {/* Keyed by what is open, so that nothing read of one is ever shown of another. */}
      {reason !== undefined && 'user' in target && (
        <UserInspection key={key} admin={admin} userId={target.user} reason={reason} knownName={name} settings={settings} paused={paused} onOpen={open} targetHref={targetHref} />
      )}
      {reason !== undefined && 'workspace' in target && (
        <WorkspaceInspection
          key={key}
          admin={admin}
          workspaceId={target.workspace}
          reason={reason}
          knownTitle={name}
          settings={settings}
          paused={paused}
          onSettingsStale={refresh}
          onRefreshReport={openedFrom.retry}
          report={report && { id: report.id, grant: report.grant }}
          onOpen={open}
          targetHref={targetHref}
          onShowWorkspaceAudit={onShowWorkspaceAudit}
          workspaceAuditHref={workspaceAuditHref}
        />
      )}
    </div>
  )
}

/**
 * The people and workspaces part: where an admin finds an account or a workspace and looks into
 * how it is set up. With nothing open (`target`, from the address) it lists the deployment's
 * accounts or its workspaces, narrowed by a search the server makes. Opening one asks why first,
 * once in a visit for each (`reasons`, which the caller keeps), as every open and every read
 * through it is recorded in the audit log under that reason; one opened from a feedback report
 * (`reportId`, from the address too) starts from the report. Then it shows the account
 * (`UserInspection`) or the workspace (`WorkspaceInspection`), each of which goes on to the
 * other: a workspace to its owner, an account to its workspaces.
 */
export const AdminDirectory = (props: AdminDirectoryProps) => {
  // The last capability stays in hand between connections, so that what was searched for, what
  // was found and what is open stay as they were, to be read again over the next.
  const held = useHeldAdmin()
  if (!held) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading…</p>
  return <DirectoryParts admin={held.admin} paused={!held.live} {...props} />
}
