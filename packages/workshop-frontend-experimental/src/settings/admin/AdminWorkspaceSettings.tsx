import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Checkbox } from '@cloudflare/kumo'
import { RefreshCwIcon } from '@/components/icons'
import {
  ADMIN_ACCESS_ERROR_CODES,
  ADMIN_GRANT_ERROR_CODES,
  getAdminAccessErrorCode,
  getAdminGrantErrorCode,
  type AdminContentRequest,
  type AdminWorkspaceRecord,
} from '@gadgets/workshop-shared/api'
import { CopyValueButton } from '@/blocks/CopyValueButton'
import { Button, ListGroup, SettingsGroup, Tag, TextField } from '@gadgets/ui'
import { useLoadMoreFocus } from '@/hooks/useLoadMoreFocus'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../useAttempt'
import type { AdminCapability } from './AdminContext'
import { AdminSettingsStatus } from './AdminSettingsStatus'
import { RequestDecision, type DecisionOutcome } from './audit/RequestDecision'
import { useAdminSettings } from './useAdminSettings'
import { TransferDialog, type TransferAsked } from './workspaces/TransferDialog'
import { useTransferOutcomes } from './workspaces/TransferOutcomesContext'
import {
  completedElsewhere, decidedAt, findWorkspace, handoffLink, heldReturns, heldUntil, ineligibleOf, movedTo, replacedBy, requestsOf, resultOf, retireMoved, retireReturned, sameOwner, transferDecided, workspaceQuery,
  type TransferOutcomes, type TransferResult, type WorkspaceFilter,
} from './workspaces/transferRequests'

const TIME = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

const OWNER_CHANGED = 'Not attempted: what is waiting on these workspaces, who owns them, or whether they are still listed changed while the others were asked for. Check them, then ask again.'

// For a tag that names someone, whose id can be longer than a phone is wide: it wraps within its row.
const WRAPS = 'h-auto max-w-full whitespace-normal wrap-anywhere'

const UNCONFIRMED_BEFORE = 'Not attempted: the transfer asked for before these was not confirmed. Check it, then ask again.'

const LEFT_PENDING = 'Not attempted: the transfer asked for before these was left waiting for approval, where it was to be approved as it was asked for. Check it, then ask again.'

// What a server that has no such call, or takes the request as malformed, answers with: it took
// no request, as a reply that never came may have.
const NOT_TAKEN = 'Not transferred: the server could not take the request, which it does not until it is updated to transfer workspaces.'

const LOST_REPLY = 'Not confirmed: the reply never came, so it may have gone through. Check this workspace here or in the Audit part before trying again.'

// What is said above the list of the last thing done, as there are no toasts.
type Said = NonNullable<TransferOutcomes['said']>

// What a batch of results comes to, in a line.
const sayResults = (results: TransferResult[], owned: boolean): Said => {
  const failed = results.filter((result) => result.failed).length
  if (results.length === 1) {
    const [{ workspace, text }] = results as [TransferResult]
    const title = workspace.title || 'Untitled'
    return { text: `${failed ? `Transfer of ${title} needs attention` : owned ? `Transferred ${title}` : `Asked to transfer ${title}`}: ${text}`, failed: failed > 0, ofResults: true }
  }
  return {
    text: failed
      ? `${failed} of ${results.length} transfers need attention. Each workspace’s result is listed below.`
      : `${owned ? 'Transferred' : 'Asked to transfer'} ${results.length} workspaces. Each workspace’s result is listed below.`,
    failed: failed > 0,
    ofResults: true,
  }
}

type WorkspacePartsProps = {
  admin: AdminCapability
  /** Whether `admin` is the connection's own: between connections it is the last one's, kept so that what is drafted here stays, and nothing can be asked of it. */
  connected: boolean
  /** Whether the signed-in admin is a super admin, as the settings last read said; undefined from a backend that does not say. */
  superAdmin: boolean | undefined
  /** The capability those settings were read through, which their answer is the role of. */
  settingsOf: AdminCapability | undefined
}

const WorkspaceParts = ({ admin, connected, superAdmin: settingsSuperAdmin, settingsOf }: WorkspacePartsProps) => {
  // Whether the admin is a super admin, with the capability that said so: the server approves a
  // transfer by the role it has for them now, and nothing is asked for until this connection
  // has answered. The settings the part opened under say it where this capability read them, as
  // on first opening it; after a reconnect they may be an earlier connection's, and the new
  // capability is asked.
  const [role, setRole] = useState<{ of: AdminCapability | undefined; superAdmin: boolean | undefined }>(
    () => ({ of: undefined, superAdmin: settingsSuperAdmin }))
  const [roleFailed, setRoleFailed] = useState(false)
  const fromSettings = settingsOf === admin
  const roleKnown = fromSettings || role.of === admin
  const superAdmin = fromSettings ? settingsSuperAdmin : role.superAdmin
  const { user } = useApi()
  const notice = useConnectionNotice()
  const [outcomes, setOutcomes] = useTransferOutcomes()
  const { results, moved, inFlight, settled, said } = outcomes
  const [draft, setDraft] = useState<WorkspaceFilter>({ owner: '', query: '' })
  const [filter, setFilter] = useState<WorkspaceFilter>(draft)
  // Bumped to list again, from the first page (Refresh, and after a transfer or a decision).
  const [loads, setLoads] = useState(0)
  const [workspaces, setWorkspaces] = useState<AdminWorkspaceRecord[]>()
  const [nextCursor, setNextCursor] = useState<string>()
  const [failed, setFailed] = useState<string>()
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreProblem, setMoreProblem] = useState<string>()
  // Every request the deployment still keeps, pending or resolved within the last day: those to
  // transfer a workspace and those to read one's content, since either holds up another.
  const [requests, setRequests] = useState<AdminContentRequest[]>([])
  // The requests could not be listed, so none waiting is shown and no row says one waits.
  const [requestsFailed, setRequestsFailed] = useState<string>()
  // Whether the requests, and the directory, have answered for the listing in force: until both
  // have, no row is known to be free to transfer, and the rows a reload keeps are the last one's.
  const [requestsReady, setRequestsReady] = useState(false)
  const [listed, setListed] = useState(false)
  // The workspaces the open dialog asks about that the listing in force leaves out, as a reload
  // to its first page does one from a later page, each as the directory has it by id: null where
  // it has none, and absent until it has answered.
  const [lookedUp, setLookedUp] = useState<Record<string, AdminWorkspaceRecord | null>>({})
  // One of them could not be asked for, so it stays unknown until the listing is read again.
  const [lookupFailed, setLookupFailed] = useState(false)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set())
  // The workspaces the open dialog asks about: those selected, or the one whose row asked.
  const [asking, setAsking] = useState<AdminWorkspaceRecord[]>()
  // What waited on the workspaces the open dialog asks about when the admin last asked from it,
  // or opened it: a listing read since may have changed what the dialog says a transfer
  // replaces, which is then to be read before anything is sent.
  const confirmed = useRef('')
  const [hint, setHint] = useState(false)
  // What each row's id is named by, for the controls it describes.
  const rowIds = useId()
  // What waits on the workspaces the open dialog asks about changed as it was submitted.
  const [changed, setChanged] = useState<false | 'changed' | 'unchecked'>(false)
  const list = useRef<HTMLDivElement>(null)
  // The listing in force, which a page asked for under an earlier one must not be added to.
  const listing = useRef(0)
  // The workspaces a later page of the listing in force has read, by id: each is listed as that
  // page had it, not as asking for it by id found it before.
  const laterRead = useRef(new Set<string>())
  // Set to the listing in force as something is done that takes a card away once the lists are
  // read again: the list takes the focus that card held, once a later listing has answered.
  const refocus = useRef<number>(undefined)
  const pressedLoadMore = useLoadMoreFocus(list, '[data-workspace-id]', loadingMore)

  useEffect(() => {
    // Nothing is read over a lost connection, which could only fail: what is shown stays, and
    // the next connection's capability reads it again.
    if (!connected) return
    let stale = false
    const current = ++listing.current
    setFailed(undefined)
    setRequestsReady(false)
    setListed(false)
    setLookedUp({})
    laterRead.current = new Set()
    setLookupFailed(false)
    // A page still on its way belongs to the listing this one replaces, and is dropped, and so
    // is the cursor, which pages that listing: no more is offered until this one's first page.
    setLoadingMore(false)
    setNextCursor(undefined)
    setMoreProblem(undefined)
    admin.listWorkspaces(workspaceQuery(filter)).then(
      (page) => {
        if (stale) return
        setWorkspaces(page.workspaces)
        setNextCursor(page.nextCursor)
        setListed(true)
        setOutcomes((held) => retireMoved(held, page.workspaces))
        const lookUp = (id: string, owner?: string) => findWorkspace((query) => admin.listWorkspaces(query), id, owner)
        // A workspace the open dialog asks about that this page leaves out is asked for by id:
        // it may only be on a later page, as it was.
        for (const { id, owner } of asking ?? []) {
          if (page.workspaces.some((workspace) => workspace.id === id)) continue
          lookUp(id, owner.id).then(
            (found) => {
              // A page read since lists it as it is now, which this, asked for before, does not.
              if (!stale && !laterRead.current.has(id)) setLookedUp((held) => ({ ...held, [id]: found ?? null }))
            },
            () => {
              // Not the same as finding none: it is not known, and the dialog offers to try again.
              if (!stale) setLookupFailed(true)
            },
          )
        }
        // One the filter leaves out is asked for by id too: under its new owner it may never be
        // listed here, and would keep its guard for a later transfer back to find.
        for (const id of Object.keys(moved)) {
          if (page.workspaces.some((workspace) => workspace.id === id)) continue
          lookUp(id, moved[id]?.to).then(
            (found) => {
              if (!stale && found) setOutcomes((held) => retireMoved(held, [found]))
            },
            () => {},
          )
        }
      },
      (error) => {
        if (!stale) setFailed(messageOf(error))
      },
    )
    // The workspaces show without the requests: a failure to list those is said above them.
    admin.listContentAccessRequests().then(
      (answered) => {
        if (stale) return
        setRequests(answered)
        setRequestsFailed(undefined)
        setRequestsReady(true)
      },
      (error) => {
        if (stale) return
        // Nothing can be transferred until it succeeds: a workspace held for someone would
        // otherwise be given to another unseen.
        setRequests([])
        setRequestsFailed(messageOf(error))
      },
    )
    return () => {
      stale = true
      // Unless a newer listing began meanwhile, none is in force until the next begins.
      if (listing.current === current) listing.current++
    }
    // What the dialog asks about and what is guarded are read as they are when a listing begins.
  }, [admin, connected, filter, loads, settled])

  useEffect(() => {
    if (!connected || fromSettings || role.of === admin) return
    let stale = false
    setRoleFailed(false)
    admin.getSettings().then(
      (view) => {
        if (!stale) setRole({ of: admin, superAdmin: view.superAdmin })
      },
      () => {
        if (!stale) setRoleFailed(true)
      },
    )
    return () => {
      stale = true
    }
    // Asked again with the lists, which is what the dialog's Try again reads again.
  }, [admin, connected, fromSettings, loads])

  // Once both lists have answered, a guard on a workspace a later transfer gave back to the
  // owner listed is taken out for good. Where that transfer is only held for them, the request
  // does not say whether they have taken it, so the workspace is read again by id: the
  // directory listing them still, after that approval, is what says they have.
  useEffect(() => {
    if (!connected || !requestsReady || !listed || !workspaces) return
    setOutcomes((held) => retireReturned(held, workspaces, requests))
    let stale = false
    for (const row of heldReturns(moved, workspaces, requests)) {
      findWorkspace((query) => admin.listWorkspaces(query), row.id, row.owner.id).then(
        (found) => {
          if (stale || !found) return
          // The list shows it as found: under another owner still, a row left under the owner
          // the guard held would offer a transfer from someone who no longer has it.
          setLookedUp((held) => ({ ...held, [found.id]: found }))
          setOutcomes((held) => retireReturned(retireMoved(held, [found]), [found], requests, true))
        },
        () => {},
      )
    }
    return () => {
      stale = true
    }
  }, [admin, connected, requestsReady, listed, workspaces, requests, moved, setOutcomes])

  // A card that held the focus has gone: the list takes it, rather than the page.
  useEffect(() => {
    if (refocus.current === undefined || listing.current === refocus.current) return
    // The card goes with the answer, or stays where the lists could not be read.
    if (!(requestsReady && listed) && failed === undefined && requestsFailed === undefined) return
    refocus.current = undefined
    if (document.activeElement === null || document.activeElement === document.body) list.current?.focus()
  })

  // A transfer held for its new owner is over once its time to open the workspace is: the rows
  // are drawn again then, so that a tab left open does not go on offering its link.
  const [, setExpired] = useState(0)
  useEffect(() => {
    const deadlines = requests
      .filter((request) => request.state === 'approved' && request.transfer?.completed === false)
      .map(heldUntil)
      .filter((deadline) => deadline > Date.now())
    if (deadlines.length === 0) return
    // No further off than a timer can be set for.
    const timer = setTimeout(() => setExpired((count) => count + 1), Math.min(Math.min(...deadlines) - Date.now(), 2 ** 31 - 1))
    return () => clearTimeout(timer)
  })

  // Lists again from the first page. The rows stay while it loads.
  const reload = () => {
    setSelectedIds(new Set())
    setLoads((count) => count + 1)
  }

  const loadMore = async () => {
    if (nextCursor === undefined || notice?.blocked()) return
    const current = listing.current
    setLoadingMore(true)
    setMoreProblem(undefined)
    try {
      const page = await admin.listWorkspaces(workspaceQuery(filter, nextCursor))
      // A search or a reload began meanwhile: this page belongs to the listing it replaced.
      if (listing.current !== current) return
      setWorkspaces((held) => [...held ?? [], ...page.workspaces])
      // The page is newer than anything asked for by id before it, which it replaces.
      for (const { id } of page.workspaces) laterRead.current.add(id)
      setLookedUp((held) => Object.fromEntries(Object.entries(held).filter(([id]) => !laterRead.current.has(id))))
      setOutcomes((held) => retireMoved(held, page.workspaces))
      setNextCursor(page.nextCursor)
    } catch (error) {
      if (listing.current === current) setMoreProblem(`Couldn’t load more workspaces: ${messageOf(error)}`)
    } finally {
      // Unless a newer listing began, whose own paging this would cut short.
      if (listing.current === current) setLoadingMore(false)
    }
  }

  // The rows as the directory last had them: one asked for by id since the listing was read is
  // as that found it, and gone where it found none.
  // One found under another owner stays where it still answers the listing in force, as the
  // directory would: its owner is the one the list is narrowed to, if any, and its id, title or
  // owner has the words searched for, if any.
  const answers = ({ id, title, owner }: AdminWorkspaceRecord) =>
    (filter.owner === '' || owner.id === filter.owner) &&
    [id, title, owner.id].some((text) => text.toLowerCase().includes(filter.query.toLowerCase()))
  const shown = (workspaces ?? []).flatMap((row) => {
    const newer = lookedUp[row.id]
    if (newer === undefined) return [row]
    return newer === null || (newer.owner.id !== row.owner.id && !answers(newer)) ? [] : [newer]
  })
  const ready = connected && roleKnown && requestsReady && listed && inFlight === 0
  // A workspace with a request waiting can't be put in a transfer; one held for a new owner can.
  const blocked = (workspace: AdminWorkspaceRecord) => !ready ||
    requestsOf(workspace, requests).waiting !== undefined || movedTo(moved, workspace) !== undefined
  const selectable = shown.filter((workspace) => !blocked(workspace))
  const selected = selectable.filter((workspace) => selectedIds.has(workspace.id))
  const pending = requests.filter((request) => request.transfer !== undefined && request.state === 'pending')
  // `workspace` as the directory has it now: what asking for it by id found, which is newer
  // than the listing, or its row in the listing; null where it has none, undefined until it
  // answers.
  const rowOf = ({ id }: AdminWorkspaceRecord) => (lookedUp[id] !== undefined ? lookedUp[id] : shown.find((row) => row.id === id))

  const toggle = (id: string, checked: boolean) => {
    setHint(false)
    setSelectedIds((ids) => {
      const next = new Set(ids)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const search = (event: FormEvent) => {
    event.preventDefault()
    if (notice?.blocked()) return
    // The rows shown answer the filter being replaced, so nothing can be selected, transferred
    // or paged from them while the new one's first page is on its way.
    setSelectedIds(new Set())
    setWorkspaces(undefined)
    setFilter({ owner: draft.owner.trim(), query: draft.query.trim() })
  }

  // What waits on `of`, as `from` say: what the dialog tells the admin a transfer of them replaces.
  const waitsOf = (of: readonly AdminWorkspaceRecord[], from: readonly AdminContentRequest[]) => JSON.stringify(of.map((workspace) => {
    const { waiting, held, unconfirmed } = requestsOf(workspace, [...from])
    return [waiting?.id, held?.id, unconfirmed?.id]
  }))
  // Opens the dialog for `workspaces`, keeping what waits on them as it then says.
  const ask = (workspaces: AdminWorkspaceRecord[]) => {
    confirmed.current = waitsOf(workspaces, requests)
    setAsking(workspaces)
  }

  // Asks for each workspace's transfer, one request apiece, and keeps what came of each. Resolves
  // with what is wrong with the new owner when that stopped the first, and so every one of them.
  const requestTransfers = async (chosen: AdminWorkspaceRecord[], { newOwner, keepPreviousOwner, reason }: TransferAsked): Promise<string | undefined> => {
    if (notice?.blocked()) return undefined
    // What waits on the chosen workspaces is read again first: an approval made elsewhere since
    // the list loaded may hold one for someone this would replace, unseen. Where it differs from
    // what the dialog showed, the dialog shows it as it is now, to be asked for again.
    const waits = (from: AdminContentRequest[]) => waitsOf(chosen, from)
    // What the dialog says waits on them changed under it, as a listing was read again: the
    // admin has not asked knowing it, so nothing is sent until they ask again.
    if (waits(requests) !== confirmed.current) {
      confirmed.current = waits(requests)
      setChanged('changed')
      return undefined
    }
    const current = listing.current
    // Each is asked for by id too: one deleted, or taken by a new owner it was held for, since
    // the dialog opened is in no request. None of the batch is sent where the directory no
    // longer has one under the owner shown: the dialog then says which, to be chosen again.
    let found: (AdminWorkspaceRecord | undefined)[]
    try {
      found = await Promise.all(chosen.map(({ id, owner }) => findWorkspace((query) => admin.listWorkspaces(query), id, owner.id)))
    } catch {
      // Not known, so nothing is sent: the dialog says so, and keeps what is written to ask again.
      if (listing.current === current) setChanged('unchecked')
      return undefined
    }
    if (listing.current !== current) {
      setChanged('changed')
      return undefined
    }
    // Read after the owners are, with nothing awaited between comparing it and asking: an
    // approval made while they were read is then seen before anything is sent.
    let latest: AdminContentRequest[]
    try {
      latest = await admin.listContentAccessRequests()
    } catch (error) {
      if (listing.current !== current) return undefined
      setRequests([])
      setRequestsFailed(messageOf(error))
      setRequestsReady(false)
      return undefined
    }
    // The part listed again while this was read, or was left: what the dialog shows now is newer
    // than what this compared, so nothing is sent, and the dialog is the admin's to read again.
    if (listing.current !== current || waits(latest) !== waits(requests)) {
      if (listing.current === current) {
        setRequests(latest)
        confirmed.current = waits(latest)
      }
      setChanged('changed')
      return undefined
    }
    // A transfer the server has carried out since takes a workspace from the owner the dialog
    // shows, which the directory may not list yet: none of the batch is sent, and the dialog
    // says which can no longer be transferred.
    const left = completedElsewhere(chosen, latest)
    const elsewhere = chosen.flatMap((workspace, index): [string, AdminWorkspaceRecord | null][] =>
      found[index]?.owner.id === workspace.owner.id ? [] : [[workspace.id, found[index] ?? null]])
    if (elsewhere.length > 0) {
      setRequests(latest)
      setLookedUp((held) => ({ ...held, ...Object.fromEntries(elsewhere) }))
      // The list shows them as found, and they are no longer selected: with the dialog closed to
      // choose again, a deleted one is gone from it and one that moved is under its new owner.
      setSelectedIds((ids) => new Set([...ids].filter((id) => !elsewhere.some(([gone]) => gone === id))))
      return undefined
    }
    if (Object.keys(left).length > 0) {
      setRequests(latest)
      setOutcomes((held) => ({ ...held, moved: { ...held.moved, ...left } }))
      return undefined
    }
    setChanged(false)
    const came: (TransferResult & { owned: boolean; at?: number })[] = []
    setOutcomes((held) => ({ ...held, inFlight: chosen.length }))
    let unattempted = 'Not attempted.'
    for (const workspace of chosen) {
      if (came.length > 0) {
        // What waits on it is read again once those before it have been asked for: an approval
        // made meanwhile may hold it for someone other than the dialog said this would replace.
        // Where it has, or cannot be read, the rest are left, to be looked at and asked for again.
        const waitsOn = (from: AdminContentRequest[]) => {
          const { waiting, held, unconfirmed } = requestsOf(workspace, from)
          return JSON.stringify([waiting?.id, held?.id, unconfirmed?.id])
        }
        try {
          const now = await admin.listContentAccessRequests()
          // A transfer carried out meanwhile, which waits on nothing, took it from the owner shown.
          if (waitsOn(now) !== waitsOn(latest) || Object.keys(completedElsewhere([workspace], now)).length > 0) {
            unattempted = OWNER_CHANGED
            break
          }
        } catch {
          unattempted = 'Not attempted: what is waiting on these workspaces could not be read again. Check them, then ask again.'
          break
        }
      }
      try {
        // Naming the owner the dialog showed: one that changed hands meanwhile is refused.
        const request = await admin.requestOwnershipTransfer(workspace.id, newOwner, keepPreviousOwner, reason, workspace.owner.id)
        came.push({ ...resultOf(workspace, request, window.location.origin), at: decidedAt(request) })
        // Promised as approved when asked for, and left waiting: the rest are not filed as
        // approvals nobody expected to have to give.
        if (superAdmin && request.state === 'pending') {
          unattempted = LEFT_PENDING
          break
        }
        // An approval the workspace refused, or never answered, may be one it changed hands
        // under: the rest are left, to be looked at and asked for again.
        if (request.state === 'failed') {
          unattempted = UNCONFIRMED_BEFORE
          break
        }
      } catch (error) {
        const code = getAdminGrantErrorCode(error) ?? getAdminAccessErrorCode(error)
        if (code === ADMIN_GRANT_ERROR_CODES.newOwnerNotFound && came.length === 0) {
          // Nothing was asked for, so nothing is under way: the dialog stays, to name another.
          setOutcomes((held) => ({ ...held, inFlight: 0 }))
          return messageOf(error)
        }
        // A refusal the server names changed nothing. Anything else is a reply that never came:
        // the server goes on with a request it took, so the transfer may have gone through.
        came.push({ workspace, failed: true, owned: false, text: code !== undefined ? `Not transferred: ${messageOf(error)}` : error instanceof TypeError ? NOT_TAKEN : LOST_REPLY })
        // Only one that is its new owner's already leaves the rest worth asking for.
        if (code !== ADMIN_GRANT_ERROR_CODES.alreadyOwner) {
          // One that changed hands, left the directory, or that a request came to wait on, as
          // the batch was asked for is reason to look at the rest again.
          if (code === ADMIN_GRANT_ERROR_CODES.workspaceChanged || code === ADMIN_GRANT_ERROR_CODES.requestPending ||
              code === ADMIN_GRANT_ERROR_CODES.workspaceUnlisted || code === ADMIN_ACCESS_ERROR_CODES.workspaceNotFound) {
            unattempted = OWNER_CHANGED
          }
          break
        }
      }
    }
    for (const workspace of chosen.slice(came.length)) came.push({ workspace, failed: true, owned: false, text: unattempted })
    setAsking(undefined)
    setSelectedIds(new Set())
    refocus.current = listing.current
    // Its settling is what lists the workspaces again, here or in whichever part shows by then,
    // where what came of it is said too.
    setOutcomes((held) => ({
      ...held,
      said: sayResults(came, came.every((result) => result.owned)),
      results: came.map(({ workspace, text, failed: needsAttention }) => ({ workspace, text, failed: needsAttention })),
      inFlight: 0,
      settled: held.settled + 1,
      moved: {
        ...held.moved,
        ...Object.fromEntries(came.filter((result) => result.owned).map(({ workspace, at = Date.now() }) => [workspace.id, { from: workspace.owner.id, to: newOwner, at }])),
      },
    }))
    return undefined
  }

  const decided = (request: AdminContentRequest, { text, failed: notDone, approved }: DecisionOutcome) => {
    refocus.current = listing.current
    setSelectedIds(new Set())
    // The owner it left is the request's: the directory's row may be older or newer than the
    // queue, and gives that owner's whole id only where it is theirs.
    const listedOwner = shown.find((workspace) => workspace.id === request.workspaceId)?.owner.id
    const from = listedOwner !== undefined && sameOwner(request.workspaceOwner, listedOwner) ? listedOwner : undefined
    // Kept for the visit, as the part may have been left while the decision was on its way.
    setOutcomes((held) => ({ ...transferDecided(held, approved, from), said: { text, failed: notDone } }))
  }


  return (
    <>
      {/* Mounted before anything is done, so the first outcome is announced as it lands. */}
      <p role="status" className={said && !said.failed ? 'px-5 text-base text-kumo-subtle wrap-anywhere' : 'sr-only'}>{said && !said.failed ? said.text : ''}</p>
      {said?.failed && <p role="alert" className="px-5 text-base text-kumo-danger wrap-anywhere">{said.text}</p>}

      {results !== null && (
        <SettingsGroup
          title="Last transfer"
          action={(
            <Button
              onClick={() => {
                // The card goes, and the focus its button held with it.
                list.current?.focus()
                // What was said of them goes with them; a decision's outcome, said since, stays.
                setOutcomes((held) => ({ ...held, results: null, said: held.said?.ofResults ? null : held.said }))
              }}
            >
              Dismiss
            </Button>
          )}
          plain
        >
          <ul className="flex flex-col gap-3 px-5">
            {results.map(({ workspace, text, failed: needsAttention }) => (
              <li key={workspace.id} className="flex flex-col">
                <span className="text-base text-kumo-default wrap-anywhere">{workspace.title || 'Untitled'}</span>
                <span className="font-mono text-xs text-kumo-subtle wrap-anywhere">{workspace.id}</span>
                <span className={`text-sm wrap-anywhere ${needsAttention ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>{text}</span>
              </li>
            ))}
          </ul>
        </SettingsGroup>
      )}

      {inFlight > 0 && asking === undefined && (
        <p role="status" className="px-5 text-base text-kumo-subtle">
          Asking to transfer {inFlight} {inFlight === 1 ? 'workspace' : 'workspaces'}. No other can be asked for until each has answered; what came of them
          shows here then.
        </p>
      )}

      {roleFailed && connected && !roleKnown && (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-danger">
          Couldn’t check whether you are a super admin, so no transfer can be asked for here until that loads.
          <Button
            variant="ghost"
            onClick={() => {
              refocus.current = listing.current
              if (!notice?.blocked()) reload()
            }}
          >
            Try again
          </Button>
        </p>
      )}

      {requestsFailed !== undefined && (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-danger">
          Couldn’t load which transfers are waiting, so none can be approved, denied or asked for here until it loads: {requestsFailed}
          <Button
            variant="ghost"
            onClick={() => {
              refocus.current = listing.current
              reload()
            }}
          >
            Try again
          </Button>
        </p>
      )}

      {pending.length > 0 && (
        <SettingsGroup title="Transfers waiting for approval" plain>
          <ul className="flex flex-col gap-3 px-5">
            {pending.map((request) => (
              <li key={request.id} className="flex flex-col gap-2 rounded-(--surface-radius) bg-kumo-tint p-4">
                <p className="text-base font-medium text-kumo-default wrap-anywhere">
                  {request.workspaceTitle || 'Untitled'}: {request.workspaceOwner} to {request.transfer?.newOwner}
                </p>
                <p className="font-mono text-xs text-kumo-subtle wrap-anywhere">{request.workspaceId}</p>
                <p className="text-sm text-kumo-subtle wrap-anywhere">
                  {request.transfer?.keepPreviousOwner ? 'The previous owner is to stay as a collaborator who can edit.' : 'The previous owner is to lose access.'}{' '}
                  Requested by {request.requestedBy}: {request.reason}
                </p>
                <RequestDecision
                  admin={admin}
                  request={request}
                  userId={user.id}
                  // A transfer is bounded by the write switch, not the level.
                  approvable
                  superAdmin={superAdmin}
                  replaces={replacedBy(request, requests)}
                  onDecided={(outcome) => decided(request, outcome)}
                />
              </li>
            ))}
          </ul>
        </SettingsGroup>
      )}

      <SettingsGroup
        title="Workspaces"
        description="The workspaces the deployment’s directory lists, by owner: their titles and owners, never their content. An older workspace is listed once someone has opened it again, so a search that finds none does not show an owner has none. Transferring one gives it a new owner, once a super admin asks for it or approves it."
        action={<Button icon={RefreshCwIcon} disabled={!listed && failed === undefined} onClick={() => { if (!notice?.blocked()) reload() }}>Refresh</Button>}
        plain
      >
        <form role="search" aria-label="Filter workspaces" onSubmit={search} className="grid grid-cols-1 items-end gap-2 px-5 sm:grid-cols-[1fr_1fr_auto]">
          <TextField label="Owner" placeholder="name@company.com" autoComplete="off" spellCheck={false} value={draft.owner} onValueChange={(owner) => setDraft({ ...draft, owner })} />
          <TextField label="Search" placeholder="Launch tracker" value={draft.query} onValueChange={(query) => setDraft({ ...draft, query })} />
          <Button type="submit">Search</Button>
        </form>
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-3 px-5">
          <p aria-live="polite" className="text-sm text-kumo-subtle">
            {workspaces === undefined
              ? failed === undefined ? 'Loading…' : ''
              : selected.length === 0
                ? `${shown.length}${nextCursor === undefined ? '' : '+'} ${shown.length === 1 ? 'workspace' : 'workspaces'}`
                : `${selected.length} of ${shown.length} selected`}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {hint && <p role="alert" className="text-sm text-kumo-danger">Select the workspaces to transfer first.</p>}
            {selectable.length > 0 && (
              <Button
                variant="ghost"
                onClick={() => {
                  setHint(false)
                  setSelectedIds(selected.length === selectable.length ? new Set() : new Set(selectable.map(({ id }) => id)))
                }}
              >
                {selected.length === selectable.length ? 'Select none' : 'Select all'}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={!ready || failed !== undefined}
              onClick={() => {
                if (notice?.blocked()) return
                if (selected.length === 0) setHint(true)
                else ask(selected)
              }}
            >
              {selected.length === 0 ? 'Transfer ownership' : `Transfer ${selected.length} selected`}
            </Button>
          </div>
        </div>
        <div ref={list} tabIndex={-1} aria-label="Workspaces" aria-busy={!listed && failed === undefined} className="flex flex-col gap-3 outline-none">
          {workspaces === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading the workspaces…</p>}
          {failed !== undefined && (
            <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-danger">
              Couldn’t load the workspaces: {failed}
              <Button variant="ghost" onClick={reload}>Try again</Button>
            </p>
          )}
          {workspaces !== undefined && failed === undefined && shown.length === 0 && (
            <p className="px-5 text-base text-kumo-subtle">
              {filter.owner || filter.query ? 'The directory lists no workspace that matches. One not opened in a long time may be missing.' : 'The directory lists no workspaces yet.'}
            </p>
          )}
          {workspaces !== undefined && failed === undefined && shown.length > 0 && (
            <div className={listed ? undefined : 'opacity-60'}>
              <ListGroup label="Workspaces">
                {shown.map((workspace) => {
                  const { waiting, held, unconfirmed } = requestsOf(workspace, requests)
                  const gone = movedTo(moved, workspace)
                  const unavailable = blocked(workspace)
                  const title = workspace.title || 'Untitled'
                  return (
                    <div key={workspace.id} data-workspace-id={workspace.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
                      <Checkbox
                        aria-label={`Select ${title}`}
                        // By its id, which alone tells apart two of one title and owner.
                        aria-describedby={`${rowIds}-${workspace.id}`}
                        checked={selectedIds.has(workspace.id) && !unavailable}
                        disabled={unavailable}
                        onCheckedChange={(checked) => toggle(workspace.id, checked === true)}
                      />
                      <div className="flex min-w-0 flex-1 basis-64 flex-col">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="text-base text-kumo-default wrap-anywhere">{title}</span>
                          {waiting && <Tag>{waiting.transfer ? 'Transfer pending' : 'Content request pending'}</Tag>}
                          {held && <Tag className={WRAPS}>Waiting for {held.transfer?.newOwner} to open it</Tag>}
                          {/* Beside the tag, which does not wrap, so that a phone's width holds both. */}
                          {held && <span className="text-sm text-kumo-subtle">by <time dateTime={new Date(heldUntil(held)).toISOString()}>{TIME.format(heldUntil(held))}</time></span>}
                          {unconfirmed && <Tag>Last transfer not confirmed</Tag>}
                          {(held ?? unconfirmed) && (!requestsReady || !listed) && <span role="status" className="text-sm text-kumo-subtle">Checking who it waits for…</span>}
                          {gone !== undefined && <Tag className={WRAPS}>Transferred to {gone}</Tag>}
                        </span>
                        <span id={`${rowIds}-${workspace.id}`} className="font-mono text-xs text-kumo-subtle wrap-anywhere">{workspace.id}</span>
                        <span className="text-sm text-kumo-subtle wrap-anywhere">
                          {workspace.owner.name}{workspace.owner.name !== workspace.owner.id && ` (${workspace.owner.id})`}
                          {' · '}
                          {workspace.lastActive ? <>Last active <time dateTime={workspace.lastActive.toISOString()}>{TIME.format(workspace.lastActive)}</time></> : 'Not active yet'}
                        </span>
                      </div>
                      <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
                        {/* Its new owner does not list it until it is theirs, and the admin may not
                            either: its address, with no share key, is the way to it. Offered too
                            where the last approval is not confirmed: a transfer may be held all the
                            same, and the address is the same whoever it is held for. */}
                        {(held ?? unconfirmed) && (
                          <CopyValueButton
                            value={handoffLink(workspace.id, window.location.origin)}
                            // A handoff only where a transfer is known to wait for its new owner.
                            name={`${held ? 'Copy the handoff link' : 'Copy the workspace link'} for ${title}`}
                            // The address is too long for a row, on a phone above all.
                            label={held ? 'Copy handoff link' : 'Copy workspace link'}
                            // Who it waits for, or whose it is, is being read again: the
                            // recipient shown may have been replaced, or have taken it.
                            disabled={!requestsReady || !listed}
                          />
                        )}
                        {!unavailable && <Button aria-label={`Transfer ${title}`} aria-describedby={`${rowIds}-${workspace.id}`} onClick={() => { if (!notice?.blocked()) ask([workspace]) }}>Transfer</Button>}
                      </div>
                    </div>
                  )
                })}
              </ListGroup>
            </div>
          )}
          {moreProblem && <p role="alert" className="px-5 text-sm text-kumo-danger">{moreProblem}</p>}
          {workspaces !== undefined && nextCursor !== undefined && failed === undefined && (
            <div className="px-5"><Button disabled={loadingMore || !listed} onClick={() => { pressedLoadMore(); void loadMore() }}>{loadingMore ? 'Loading…' : 'Load more'}</Button></div>
          )}
        </div>
      </SettingsGroup>

      {asking !== undefined && (
        <TransferDialog
          workspaces={asking}
          heldFor={Object.fromEntries(asking.flatMap((workspace): [string, string | null][] => {
            const { held, unconfirmed } = requestsOf(workspace, requests)
            const recipient = held?.transfer?.newOwner
            return recipient !== undefined ? [[workspace.id, recipient]] : unconfirmed ? [[workspace.id, null]] : []
          }))}
          ineligible={listed ? ineligibleOf(asking, requests, moved, rowOf) : ineligibleOf(asking, requests, moved, () => undefined)}
          // Not known either while one the listing leaves out is being asked for by id.
          hold={!connected || !roleKnown || !requestsReady || !listed || asking.some((workspace) => rowOf(workspace) === undefined) ? 'unknown' : changed || undefined}
          // Offered once a read has failed, not while one is on its way.
          onRetry={connected && (requestsFailed !== undefined || failed !== undefined || lookupFailed || roleFailed) ? () => { if (!notice?.blocked()) setLoads((count) => count + 1) } : undefined}
          superAdmin={superAdmin}
          onCancel={() => {
            setAsking(undefined)
            setChanged(false)
          }}
          onRequest={(asked) => requestTransfers(asking, asked)}
        />
      )}
    </>
  )
}

/**
 * The deployment's workspaces, found by owner or by id and title, the way to give some of them a
 * new owner, and the transfers that wait for a super admin. Main's Workspaces tab. Listing
 * workspaces shows their titles and owners, as the deployment's directory holds them, and nothing
 * of their content. What it remembers of the transfers asked for is the settings page's for the
 * visit (`useTransferOutcomes`), so a transfer goes on, and is shown going on, across the parts.
 */
export const AdminWorkspaceSettings = () => {
  const { admin, state } = useAdminSettings()
  const { reconnecting } = useApi()
  // The last connection's capability, kept while the next is asked for, so that the part stays
  // as it is over a lost connection, a transfer being written included. Wrapped, as a stub looks
  // callable to whatever might call a function it is given.
  const [kept, setKept] = useState<{ admin: AdminCapability }>()
  if (admin && kept?.admin !== admin) setKept({ admin })
  const shown = admin ?? kept?.admin
  return (
    <AdminSettingsStatus state={state}>
      {(view) => {
        // Until the first connection's capability is there.
        if (!shown) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading…</p>
        // A lost connection's capability is still offered until the next connection is up.
        return <WorkspaceParts admin={shown} connected={admin !== null && !reconnecting} superAdmin={view.superAdmin} settingsOf={state.status === 'ready' ? state.of : undefined} />
      }}
    </AdminSettingsStatus>
  )
}
