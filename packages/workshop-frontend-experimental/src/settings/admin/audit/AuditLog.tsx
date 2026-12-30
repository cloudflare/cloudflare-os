import { useEffect, useRef, useState } from 'react'
import { ArrowLeft01Icon, ArrowRight01Icon, Cancel01Icon, ListFilterIcon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import type { AdminAccessExposure, AdminAuditKind, AdminAuditPage, AdminAuditRecord, AdminContentRequest } from '@gadgets/workshop-shared/api'
import { Button, DropdownMenu, OptionPicker, SettingsCard } from '@gadgets/ui'
import { messageOf } from '../../useAttempt'
import type { AdminCapability } from '../AdminContext'
import {
  AUDIT_EXPOSURES, AUDIT_KINDS, AUDIT_METHOD_GROUPS, filesRequest, filterKey, isFiltered, targetUserOf,
  withoutUnmatchedPending, withPendingRequests, type AuditFilter,
} from './auditFilter'
import { AuditRecordRow } from './AuditRecordRow'
import { EXPOSURE_FILTER_NAMES, KIND_NAMES } from './auditText'
import { RequestDecision, type DecisionOutcome } from './RequestDecision'

/** How many records a page of the log has. */
export const AUDIT_PAGE_SIZE = 50

// The dot that says a list's filter is on, as `ListToolbar`'s does.
const NARROWED = "after:absolute after:top-0 after:right-0 after:size-2.5 after:rounded-full after:bg-kumo-brand after:ring-2 after:ring-kumo-base after:content-['']"

const ANY_KIND = 'any'
const ANY_EXPOSURE = 'any'

const METHOD_OPTIONS = AUDIT_METHOD_GROUPS.flatMap(({ methods }) => methods.map((method) => ({ id: method, label: method })))

// The answer to one load, for the request it answered.
type Answer = { request: string } & ({ page: AdminAuditPage } | { failed: string })

// The pending requests to read a workspace's content as one load listed them, by id, which arrive
// apart from its page.
type Listed = { request: string; pending: Map<string, AdminContentRequest>; failed?: true }

const isRequest = filesRequest

// Keys that stay with their records when a load puts newer records above them, so that a row keeps
// its details open, and a decision made in them can give focus back to the row.
const rowKeys = (records: AdminAuditRecord[]) => {
  const seen = new Map<string, number>()
  return records.map((record) => {
    // A grant step names its request, which two steps of one method never share.
    const request = record.kind === 'grant' ? record.requestId : ''
    const key = `${record.at.getTime()}:${record.kind}:${record.method}:${record.admin}:${request}`
    const count = seen.get(key) ?? 0
    seen.set(key, count + 1)
    return `${key}:${count}`
  })
}

type FilterMenuProps = {
  filter: AuditFilter
  admins: string[]
  targets: string[]
  /** Whether Pending requests only is offered: the level in force is Content. It stays while set. */
  offerPending: boolean
  onFilterChange: (filter: AuditFilter) => void
}

// Ids for people, in a picker that has none chosen: theirs, with the one narrowed to among them.
const peopleOptions = (people: string[], chosen: string | undefined) =>
  [...new Set([...(chosen ? [chosen] : []), ...people])].map((person) => ({ id: person, label: person }))

/**
 * What the log is narrowed to, as a menu, as a list's filters are (`ListToolbar`): the kind, chosen
 * in place, then the admin, the action and the user reached, each a menu of its own with a field
 * to find one by. Choosing the one that is chosen again leaves that alone. Its admins are those
 * most active this week and its users those reached on the page shown, as the server lists
 * neither; any other is narrowed to from a record's details. What a call exposed is chosen in place
 * too: only a call into a workspace can expose content, and a call into a user's account always
 * exposed metadata, so a choice lists access records alone. Pending requests only lists the
 * requests an admin can still approve or deny, and goes once a choice rules them all out.
 */
const FilterMenu = ({ filter, admins, targets, offerPending, onFilterChange }: FilterMenuProps) => {
  const on = Object.values(filter).filter((value) => value !== undefined).length
  const change = (next: AuditFilter) => onFilterChange(withoutUnmatchedPending(next))
  const pick = (key: 'admin' | 'method' | 'owner') => (id: string) => change({ ...filter, [key]: filter[key] === id ? undefined : id })
  return (
    <DropdownMenu icon={ListFilterIcon} aria-label={on > 0 ? `Filter (${on} on)` : 'Filter'} triggerClassName={cn(on > 0 && NARROWED)} align="end" inPlace>
      <DropdownMenu.Label>Show only</DropdownMenu.Label>
      <DropdownMenu.RadioGroup
        aria-label="Kind"
        value={filter.kind ?? ANY_KIND}
        onValueChange={(kind) => change({ ...filter, kind: kind === ANY_KIND ? undefined : (kind as AdminAuditKind) })}
      >
        <DropdownMenu.RadioItem value={ANY_KIND}>Every kind</DropdownMenu.RadioItem>
        {AUDIT_KINDS.map((kind) => <DropdownMenu.RadioItem key={kind} value={kind}>{KIND_NAMES[kind]}</DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
      <DropdownMenu.Separator />
      <DropdownMenu.Label>Exposed</DropdownMenu.Label>
      <DropdownMenu.RadioGroup
        aria-label="Exposed"
        value={filter.exposed ?? ANY_EXPOSURE}
        onValueChange={(exposed) => change({ ...filter, exposed: exposed === ANY_EXPOSURE ? undefined : (exposed as AdminAccessExposure) })}
      >
        <DropdownMenu.RadioItem value={ANY_EXPOSURE}>Anything</DropdownMenu.RadioItem>
        {AUDIT_EXPOSURES.map((exposed) => <DropdownMenu.RadioItem key={exposed} value={exposed}>{EXPOSURE_FILTER_NAMES[exposed]}</DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
      {(offerPending || filter.pending) && (
        <>
          <DropdownMenu.Separator />
          <DropdownMenu.CheckboxItem
            checked={filter.pending === true}
            onCheckedChange={(checked) => onFilterChange(checked ? withPendingRequests(filter) : { ...filter, pending: undefined })}
          >
            Pending requests only
          </DropdownMenu.CheckboxItem>
        </>
      )}
      <DropdownMenu.Separator />
      <DropdownMenu.Submenu picker label="Admin" detail={filter.admin ? 1 : undefined}>
        <OptionPicker single aria-label="Admin" options={peopleOptions(admins, filter.admin)} value={filter.admin ?? ''} onValueChange={pick('admin')} />
      </DropdownMenu.Submenu>
      <DropdownMenu.Submenu picker label="Action" detail={filter.method ? 1 : undefined}>
        <OptionPicker single aria-label="Action" options={METHOD_OPTIONS} value={filter.method ?? ''} onValueChange={pick('method')} />
      </DropdownMenu.Submenu>
      <DropdownMenu.Submenu picker label="User reached" detail={filter.owner ? 1 : undefined}>
        <OptionPicker single aria-label="User reached" options={peopleOptions(targets, filter.owner)} value={filter.owner ?? ''} onValueChange={pick('owner')} />
      </DropdownMenu.Submenu>
      <DropdownMenu.Separator />
      {/* Always there, so that the menu keeps its size as filters are set. */}
      <DropdownMenu.Item disabled={on === 0} onSelect={() => onFilterChange({})}>
        <span className={on === 0 ? 'text-kumo-inactive' : undefined}>Clear all</span>
      </DropdownMenu.Item>
    </DropdownMenu>
  )
}

export type AuditLogProps = {
  admin: AdminCapability
  /** The signed-in admin, by canonical user id, who withdraws rather than denies their own request. */
  userId: string
  /**
   * Whether the level in force is Content, at which requests are made and approved: Pending
   * requests only is offered, and a pending request's Approve.
   */
  contentLevel: boolean
  /** Whether the signed-in admin is a super admin, who alone is offered Approve; undefined from a
   * backend older than super admins (see RequestDecision). */
  superAdmin: boolean | undefined
  /** Called once a decision on a request has settled, with what came of it, to load what it changed again. */
  onDecided: (outcome: DecisionOutcome) => void
  /** What came of the last decision, said above the log: the caller's to keep, as the log may be left while one is on its way. */
  outcome?: Pick<DecisionOutcome, 'text' | 'failed'>
  filter: AuditFilter
  onFilterChange: (filter: AuditFilter) => void
  /** Admins to offer to narrow the log to. */
  admins: string[]
  /** Goes up to load the page shown again (Refresh), staying on it. */
  reloads: number
  /**
   * Goes up to load the newest page: after a change to the settings, whose own record is there,
   * and whose retention may have taken away the pages turned to.
   */
  restarts: number
}

/**
 * The audit log, narrowed as `filter` says, a page at a time, the newest first. Older pages are
 * reached by each page's cursor, and newer ones by going back through the cursors used, so the
 * pages stay put while records arrive. What is narrowed to is said across the top, each with the
 * way to take it away. The page shown stays, fainter, until the one that replaces it is in. Each
 * load also lists which of the page's content access requests are pending, and a pending request
 * offers its decision in its record's details; what came of the last decision is said above.
 */
export const AuditLog = ({ admin, userId, contentLevel, superAdmin, onDecided, outcome, filter, onFilterChange, admins, reloads, restarts }: AuditLogProps) => {
  // The cursors of the pages turned to under this filter, the oldest page last. Forgotten once the
  // filter changes, or the log starts again, during that render.
  const under = JSON.stringify([filterKey(filter), restarts])
  const [turned, setTurned] = useState({ under, cursors: [] as string[] })
  if (turned.under !== under) setTurned({ under, cursors: [] })
  const cursors = turned.under === under ? turned.cursors : []
  const cursor = cursors.at(-1)
  const [retries, setRetries] = useState(0)
  const [answer, setAnswer] = useState<Answer>()
  const [listed, setListed] = useState<Listed>()
  // Everything a load depends on, so that the answer to an earlier one is told apart.
  const request = JSON.stringify([under, cursor ?? null, reloads, retries])

  const { admin: byAdmin, method, kind, workspace, owner, exposed, pending: onlyPending } = filter
  useEffect(() => {
    let current = true
    // Listed once the page has answered, which never waits for them: a listing taken after the
    // page marks every request on it still pending, where one taken before would miss a request
    // filed in between. Only the requests on the page are asked for, and none when it holds none.
    // A failed listing, as from a backend older than the requests, offers no request a decision.
    const listPending = (page: AdminAuditPage) => {
      const ids = page.records.flatMap((record) => (isRequest(record) ? [record.requestId] : []))
      if (ids.length === 0) {
        setListed({ request, pending: new Map() })
        return
      }
      admin.listContentAccessRequests({ pending: true, ids }).then(
        (requests) => {
          if (current) setListed({ request, pending: new Map(requests.filter((r) => r.state === 'pending').map((r) => [r.id, r])) })
        },
        () => {
          if (current) setListed({ request, pending: new Map(), failed: true })
        },
      )
    }
    admin.listAdminAudit({ admin: byAdmin, method, kind, workspace, owner, exposed, pending: onlyPending, cursor, limit: AUDIT_PAGE_SIZE }).then(
      (page) => {
        if (!current) return
        setAnswer({ request, page })
        listPending(page)
      },
      (error) => {
        if (current) setAnswer({ request, failed: messageOf(error) })
      },
    )
    return () => {
      current = false
    }
  }, [admin, byAdmin, method, kind, workspace, owner, exposed, onlyPending, cursor, request])

  const page = answer && 'page' in answer ? answer.page : undefined
  const busy = answer?.request !== request
  const failed = answer && 'failed' in answer && !busy ? answer.failed : undefined
  // The pending requests stay as listed until the listing that replaces them answers.
  const pendingRequests = listed?.pending
  const listing = listed?.request !== request
  // A page holding requests comes from a backend that has them, so a failed listing there is said:
  // its requests would otherwise look as if none could be decided.
  const listingFailed = listed?.failed === true && page?.records.some(isRequest) === true
  const keys = rowKeys(page?.records ?? [])

  // A decided request's row keeps focus when the load after it keeps the row (see AuditRecordRow).
  // When the row is gone, as under Pending requests only, focus goes to the filter menu once the
  // page and its listing are in, rather than drop to the page.
  const filterMenu = useRef<HTMLDivElement>(null)
  const decided = useRef(false)
  const decide = (said: DecisionOutcome) => {
    decided.current = true
    onDecided(said)
  }
  useEffect(() => {
    if (!decided.current || busy || (listing && failed === undefined)) return
    decided.current = false
    if (document.activeElement === document.body) filterMenu.current?.querySelector<HTMLElement>('button')?.focus()
  }, [busy, listing, failed])

  // Try again stays focusable while it retries, and is gone once a retry answers: focus it held
  // goes to the log's first row, or else the filter menu, rather than drop to the page.
  const log = useRef<HTMLDivElement>(null)
  const retried = useRef(false)
  const retryListing = () => {
    if (listing) return
    retried.current = true
    setRetries((count) => count + 1)
  }
  useEffect(() => {
    if (!retried.current || listing) return
    retried.current = false
    if (listingFailed || document.activeElement !== document.body) return
    const target = log.current?.querySelector<HTMLElement>('li > button[aria-expanded]') ?? filterMenu.current?.querySelector<HTMLElement>('button')
    target?.focus()
  }, [listing, listingFailed])
  const pageNumber = cursors.length + 1
  const targets = [...new Set(page?.records.flatMap((record) => targetUserOf(record) ?? []))]
  // A call into a workspace, a write to one and a grant step on one name the workspace and its title.
  const workspaceName = page?.records
    .flatMap((record) => (record.kind === 'workspace' || record.kind === 'write' || record.kind === 'grant' ? [record] : []))
    .find(({ workspaceId, workspaceTitle }) => workspaceId === workspace && workspaceTitle)?.workspaceTitle ?? workspace
  const turnTo = (next: string[]) => {
    if (!busy) setTurned({ under, cursors: next })
  }

  // Each filter that is on, said with the way to take it away.
  const chips = [
    filter.kind && { key: 'kind', label: KIND_NAMES[filter.kind] },
    filter.admin && { key: 'admin', label: `By ${filter.admin}` },
    filter.method && { key: 'method', label: filter.method },
    filter.owner && { key: 'owner', label: `Reached ${filter.owner}` },
    filter.workspace && { key: 'workspace', label: `In ${workspaceName}` },
    filter.exposed && { key: 'exposed', label: EXPOSURE_FILTER_NAMES[filter.exposed] },
    filter.pending && { key: 'pending', label: 'Pending requests' },
  ].filter((chip): chip is { key: keyof AuditFilter; label: string } => Boolean(chip))

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 px-5">
        <div ref={filterMenu} className="contents">
          <FilterMenu filter={filter} admins={admins} targets={targets} offerPending={contentLevel} onFilterChange={onFilterChange} />
        </div>
        {chips.map(({ key, label }) => (
          <Button
            key={key}
            variant="secondary"
            icon={<Cancel01Icon weight="bold" />}
            aria-label={`Stop showing only: ${label}`}
            onClick={() => onFilterChange({ ...filter, [key]: undefined })}
            className="max-w-full min-w-0"
          >
            <span className={cn('truncate', key === 'method' && 'font-mono')}>{label}</span>
          </Button>
        ))}
      </div>
      {/* Mounted before any decision, so the first one's outcome is announced as it lands. */}
      <p role="status" className={cn('px-5 text-base text-kumo-subtle wrap-anywhere', (!outcome || outcome.failed) && 'sr-only')}>
        {outcome && !outcome.failed ? outcome.text : ''}
      </p>
      {outcome?.failed && <p role="alert" className="px-5 text-base text-kumo-danger wrap-anywhere">{outcome.text}</p>}
      {page === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading the audit log…</p>}
      {failed !== undefined && (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
          Couldn’t load the audit log: {failed}
          <Button variant="ghost" onClick={() => setRetries((count) => count + 1)}>Try again</Button>
        </p>
      )}
      {page !== undefined && failed === undefined && (
        <>
          {listingFailed && (
            <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
              Couldn’t load which requests are pending, so none can be approved or denied here.
              <Button variant="ghost" onClick={retryListing}>Try again</Button>
            </p>
          )}
          <div ref={log} aria-busy={busy || undefined} className={cn('transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
            <SettingsCard>
              {page.records.length === 0
                ? (
                    <p className="py-4 text-kumo-subtle">
                      {pageNumber > 1 ? 'No older admin activity.' : filter.pending ? 'No request is pending.' : isFiltered(filter) ? 'No admin activity matches these filters.' : 'No admin activity is recorded yet.'}
                    </p>
                  )
                : (
                    <ul aria-label="Admin activity" className="flex flex-col">
                      {page.records.map((record, index) => {
                        const pendingRequest = isRequest(record) ? pendingRequests?.get(record.requestId) : undefined
                        return (
                          <AuditRecordRow
                            key={`${cursor ?? ''}:${keys[index]}`}
                            record={record}
                            decision={pendingRequest && (
                              <RequestDecision admin={admin} request={pendingRequest} userId={userId} approvable={pendingRequest.transfer !== undefined || contentLevel} superAdmin={superAdmin} onDecided={decide} />
                            )}
                            onFilterBy={(added) => onFilterChange({ ...filter, ...added })}
                          />
                        )
                      })}
                    </ul>
                  )}
            </SettingsCard>
          </div>
          {(pageNumber > 1 || page.nextCursor !== undefined) && (
            <nav aria-label="Audit log pages" className="flex items-center justify-between gap-3 px-5">
              <Button icon={ArrowLeft01Icon} disabled={pageNumber === 1} onClick={() => turnTo(cursors.slice(0, -1))}>Newer</Button>
              <span aria-live="polite" className="text-sm text-kumo-subtle">Page {pageNumber}</span>
              <Button disabled={page.nextCursor === undefined} onClick={() => page.nextCursor !== undefined && turnTo([...cursors, page.nextCursor])}>
                Older
                <ArrowRight01Icon aria-hidden="true" />
              </Button>
            </nav>
          )}
        </>
      )}
    </div>
  )
}
