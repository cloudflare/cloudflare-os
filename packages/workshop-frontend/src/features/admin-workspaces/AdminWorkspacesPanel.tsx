import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Badge, Button, Input, Loader, Table, useKumoToastManager } from '@cloudflare/kumo'
import { ArrowsClockwise, ArrowsLeftRight } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import {
  ADMIN_ACCESS_ERROR_CODES,
  ADMIN_GRANT_ERROR_CODES,
  ADMIN_TRANSFER_LIFETIME_SECONDS,
  getAdminAccessErrorCode,
  getAdminGrantErrorCode,
  MAX_ADMIN_AUDIT_ARG_LENGTH,
  type AdminApi,
  type AdminContentRequest,
  type AdminWorkspaceQuery,
  type AdminWorkspaceRecord,
} from '@gadgets/workshop-shared/api'
import { copyToClipboard } from '../../clipboard'
import { logRpcFailure, rpcFailureDescription } from '../../rpcErrors'
import { formatFullTimestamp } from '../../utils/formatTimestamp'
import { RequestDecision, transferOutcome } from '../admin-audit/RequestDecision'
import { TransferOwnershipDialog, type TransferRequest } from './TransferOwnershipDialog'

const CARD = 'bg-kumo-elevated border border-kumo-line rounded-xl p-6'
const PAGE_SIZE = 50

type Filter = { owner: string; query: string }

const queryFor = ({ owner, query }: Filter, cursor?: string): AdminWorkspaceQuery => ({
  ...(owner && { owner }),
  ...(query && { query }),
  ...(cursor !== undefined && { cursor }),
  limit: PAGE_SIZE,
})

// What is under way for a workspace, of the admins' requests for it: one `waiting` for a super
// admin, or for the workspace's answer to an approval, during which the server takes no other
// request for it, whether it asks to transfer the workspace or to read its content; and a
// transfer `held` for a new owner who has not opened the workspace yet, which only a later
// approval replaces. So the two are told apart: a request denied after a transfer was held leaves
// that transfer held. A transfer held for an owner the workspace has since left is over.
//
// A later approval whose answer never came may have replaced the held transfer all the same, so
// who the workspace is held for is then `unconfirmed`, and no recipient is named.
// Whether `request` was made of `workspace` under the owner the directory lists for it now. A
// request names its owner as an audit record does, which keeps an id over
// MAX_ADMIN_AUDIT_ARG_LENGTH as its start and a digest. Such an owner is taken to be the same: a
// held transfer shown that has lapsed costs less than a live one hidden.
const namesOwner = (request: AdminContentRequest, { owner }: AdminWorkspaceRecord) =>
  request.workspaceOwner === owner.id || owner.id.length > MAX_ADMIN_AUDIT_ARG_LENGTH

// The workspace with this id, as the directory lists it. Its search matches titles and owners as
// well as ids, in id order, so the pages are followed until the id is found or passed. It is
// looked for among `owner`'s first, where the owner it was last listed under is known: the
// directory reads only that owner's workspaces for those, and every workspace of the deployment
// for a search with no owner, which is then made only for one that owner no longer has.
const findWorkspace = async (admin: RpcStub<AdminApi>, id: string, owner?: string): Promise<AdminWorkspaceRecord | undefined> => {
  const among = async (of: string) => {
    let cursor: string | undefined
    do {
      const page = await admin.listWorkspaces(queryFor({ owner: of, query: id }, cursor))
      const found = page.workspaces.find((workspace) => workspace.id === id)
      if (found || page.workspaces.some((workspace) => workspace.id > id)) return found
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return undefined
  }
  return (owner ? await among(owner) : undefined) ?? await among('')
}

// Whether `stored`, an owner id as a request keeps it, is `id`, as the directory lists it: a
// request keeps an id over MAX_ADMIN_AUDIT_ARG_LENGTH as its start, an ellipsis and a digest.
const sameOwner = (stored: string, id: string) => stored === id ||
  (id.length > MAX_ADMIN_AUDIT_ARG_LENGTH && stored.includes('…#') &&
    id.startsWith(stored.slice(0, stored.lastIndexOf('…#'))))

type RequestsUnderWay = {
  waiting?: AdminContentRequest
  held?: AdminContentRequest
  unconfirmed?: AdminContentRequest
}

// Until when a transfer held for its new owner lets them take the workspace by opening it: for
// ADMIN_TRANSFER_LIFETIME_SECONDS from its approval, which is not the request's own `expiresAt`.
const heldUntil = (request: AdminContentRequest) =>
  (request.resolvedAt ?? request.requestedAt).getTime() + ADMIN_TRANSFER_LIFETIME_SECONDS * 1000

const requestsOf = (workspace: AdminWorkspaceRecord, requests: AdminContentRequest[]): RequestsUnderWay => {
  const made = requests.filter((request) => request.workspaceId === workspace.id)
  const waiting = made.find((request) => request.state === 'pending' ||
    (request.state === 'approved' && request.grantId === undefined && request.transfer?.completed === undefined))
  // The latest approval the workspace answered is the one it acted on, unless a later one failed
  // without its answer being known. Latest by when it was approved: a request made earlier can
  // reach the server, and be approved, after one made later.
  const decidedAt = (request: AdminContentRequest) => (request.resolvedAt ?? request.requestedAt).getTime()
  const decided = made
    .filter((request) => request.transfer !== undefined &&
      (request.state === 'failed' || (request.state === 'approved' && request.transfer.completed !== undefined)))
    .toSorted((a, b) => decidedAt(b) - decidedAt(a))[0] as AdminContentRequest | undefined
  if (!decided || !namesOwner(decided, workspace)) return { ...(waiting && { waiting }) }
  return {
    ...(waiting && { waiting }),
    // One whose new owner did not open the workspace in time is over too.
    ...(decided.state === 'failed' ? { unconfirmed: decided } : !decided.transfer?.completed && Date.now() < heldUntil(decided) && { held: decided }),
  }
}

/** What came of asking to transfer one workspace, kept after the dialog closes. */
export type TransferResult = {
  workspace: AdminWorkspaceRecord
  /** The user it was to be given to, as the server named them where it took the request. */
  newOwner: string
  /** What happened, in a sentence. */
  text: string
  /** It may not have gone through, or did not: the admin has something to check or redo. */
  failed: boolean
  /** The server confirmed it changed hands, which the listing may not show yet. */
  owned: boolean
}

/**
 * What the tab remembers of the transfers asked for through it, which the admin page keeps so that
 * a look at another tab does not lose it.
 */
export type TransferOutcomes = {
  /** A result per workspace of the last transfers asked for, until dismissed. */
  results: TransferResult[] | null
  /** The workspaces the server confirmed as transferred, by id, with the owner each was taken
   * from: a row is held out of another transfer for as long as the directory still lists it under
   * that owner, whether or not the results are still shown. */
  moved: Record<string, { from: string; to: string; at: number }>
  /** How many workspaces the transfers being asked for now cover, or 0: they go on while the tab
   * is away, so the tab back again shows them under way and asks for no others until they end. */
  inFlight: number
  /** How many batches of transfers have ended, for a tab that came back during one to list the
   * workspaces again when it does. */
  settled: number
}

/** Before any transfer has been asked for. */
export const NO_TRANSFER_OUTCOMES: TransferOutcomes = { results: null, moved: {}, inFlight: 0, settled: 0 }

/**
 * What the tab remembers once a decision on a request has settled, wherever on the admin page it
 * was made: the workspaces are to be listed again, and one that changed hands as it was approved
 * is held out of another transfer while the directory still lists it under `from`, the owner it
 * left, which is the request's unless the caller has the directory's.
 */
export const transferDecided = (
  held: TransferOutcomes, approved?: AdminContentRequest, from = approved?.workspaceOwner,
): TransferOutcomes => {
  const settled = { ...held, settled: held.settled + 1 }
  if (!approved?.transfer?.completed || from === undefined) return settled
  return { ...settled, moved: { ...held.moved, [approved.workspaceId]: { from, to: approved.transfer.newOwner, at: decidedAt(approved) } } }
}

// When a request was approved, or made, where it has not been: what orders a workspace's approvals.
const decidedAt = (request: AdminContentRequest) => (request.resolvedAt ?? request.requestedAt).getTime()

const OWNER_CHANGED = 'Not attempted: what is waiting on these workspaces, who owns them, or whether they are still listed changed while the others were asked for. Check them, then ask again.'

const UNCONFIRMED_BEFORE = 'Not attempted: the transfer asked for before these was not confirmed. Check it, then ask again.'

const LEFT_PENDING = 'Not attempted: the transfer asked for before these was left waiting for approval, where it was to be approved as it was asked for. Check it, then ask again.'

// What a server that has no such call, or takes the request as malformed, answers with: it took
// no request, as a reply that never came may have.
const NOT_TAKEN = 'Not transferred: the server could not take the request, which it does not until it is updated to transfer workspaces.'

const LOST_REPLY = 'Not confirmed: the reply never came, so it may have gone through. Check this ' +
  'workspace here or in the Audit tab before trying again.'

// What a request the server took came to.
const resultOf = (workspace: AdminWorkspaceRecord, request: AdminContentRequest, newOwner: string): TransferResult => {
  const result = (text: string, failed = false, owned = false) => ({ workspace, newOwner, text, failed, owned })
  switch (request.state) {
    // What came of asking: a decision on it later is said where it is made.
    case 'pending': return result('Submitted for a super admin to approve.')
    case 'denied': return result('Not transferred: another admin denied the request.', true)
    case 'expired': return result(`Not transferred: the request ran out. ${request.error ?? ''}`.trim(), true)
    // A workspace's refusal, or an answer that never came, after which it may have changed hands.
    case 'failed': return result(`Not confirmed: ${request.error ?? 'the workspace gave no answer.'}`, true)
    case 'approved': return request.transfer?.completed === undefined
      ? result('Approved. The workspace has not answered yet.')
      : result(transferOutcome(request) ?? '', false, request.transfer.completed)
  }
}

// The toast for a batch of results: what one came to, or how many of several need attention.
const resultsToast = (results: TransferResult[]) => {
  const failed = results.filter((result) => result.failed).length
  if (results.length === 1) {
    const [{ workspace, text, owned }] = results
    const title = workspace.title || 'Untitled'
    return {
      title: failed ? `Transfer needs attention: ${title}` : owned ? `Transferred ${title}` : `Asked to transfer ${title}`,
      description: text,
      variant: failed ? 'error' as const : 'success' as const,
    }
  }
  return {
    title: failed
      ? `${failed} of ${results.length} transfers need attention`
      : results.every((result) => result.owned)
        ? `Transferred ${results.length} workspaces`
        : `Asked to transfer ${results.length} workspaces`,
    description: 'Each workspace’s result is listed above the workspaces.',
    variant: failed ? 'error' as const : 'success' as const,
  }
}

/**
 * The admin page's Workspaces tab: the deployment's workspaces, found by owner or by id and title,
 * the way to give some of them a new owner, and the transfers that wait for a super admin.
 * Listing workspaces shows their titles and owners, as the deployment's directory holds them, and
 * nothing of their content.
 */
export const AdminWorkspacesPanel = ({ admin, userId, superAdmin: firstSuperAdmin, outcomes, onOutcomesChange }: {
  admin: RpcStub<AdminApi>
  outcomes: TransferOutcomes
  /** Takes what to remember next, or how to get it from what is remembered now, as a state
   * setter does: a listing that answers late updates what is held then, not what was. */
  onOutcomesChange: Dispatch<SetStateAction<TransferOutcomes>>
  /** The signed-in admin, by canonical user id, once confirmed. */
  userId: string | undefined
  /** Whether the signed-in admin is a super admin, as the admin page last read it; undefined
   * from a backend that does not say. */
  superAdmin: boolean | undefined
}) => {
  const toasts = useKumoToastManager()
  // Whether the admin is a super admin, with the capability that said so. A new connection's is
  // asked again before a transfer can be asked for over it, the first included: the server
  // approves by the role it has for them now, which the admin page's last reading, perhaps of an
  // earlier connection, may no longer be.
  const [role, setRole] = useState<{ of: RpcStub<AdminApi> | undefined; superAdmin: boolean | undefined }>(
    () => ({ of: undefined, superAdmin: firstSuperAdmin }))
  const [roleFailed, setRoleFailed] = useState(false)
  const roleKnown = role.of === admin
  const superAdmin = role.superAdmin
  const [draft, setDraft] = useState<Filter>({ owner: '', query: '' })
  const [filter, setFilter] = useState<Filter>(draft)
  // Bumped to list again, from the first page, after a transfer or a decision.
  const [loads, setLoads] = useState(0)
  const [workspaces, setWorkspaces] = useState<AdminWorkspaceRecord[] | null>(null)
  const [nextCursor, setNextCursor] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  // Every request the deployment still keeps, pending or resolved within the last day: those to
  // transfer a workspace and those to read one's content, since either holds up another.
  const [requests, setRequests] = useState<AdminContentRequest[]>([])
  // The requests could not be listed, so none waiting is shown and no row says one waits.
  const [requestsFailed, setRequestsFailed] = useState(false)
  // Whether the requests have answered for the listing in force: until then no row is known to
  // be free of one, so none can be selected or transferred.
  const [requestsReady, setRequestsReady] = useState(false)
  // Whether the directory has answered for the listing in force: the rows a reload keeps on
  // screen are the last listing's until then, and are gone if it fails, so none can be selected
  // or transferred.
  const [listed, setListed] = useState(false)
  const { results, moved, inFlight, settled } = outcomes
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set())
  // The workspaces the open dialog asks about: those selected, or the one whose row asked.
  const [asking, setAsking] = useState<AdminWorkspaceRecord[] | null>(null)
  // What waited on the workspaces the open dialog asks about when the admin last asked from it,
  // or opened it: a listing read since may have changed what the dialog says a transfer
  // replaces, which is then to be read before anything is sent.
  const confirmed = useRef('')
  const [hint, setHint] = useState(false)
  // The workspaces whose address could not be copied, by id: each shows it in a field from then on.
  const [uncopied, setUncopied] = useState<ReadonlySet<string>>(new Set())
  // Why the open dialog's last submission sent nothing: what waits on its workspaces was found
  // `changed`, or who owns them now could not be read (`unchecked`).
  const [changed, setChanged] = useState<false | 'changed' | 'unchecked'>(false)
  // The workspaces the open dialog asks about that the listing in force leaves out, as a reload
  // to its first page does one from a later page, each as the directory has it by id: null where
  // it has none, and absent until it has answered.
  const [lookedUp, setLookedUp] = useState<Record<string, AdminWorkspaceRecord | null>>({})
  // One of them could not be asked for, so it stays unknown until the listing is read again.
  const [lookupFailed, setLookupFailed] = useState(false)
  const pendingHeadingId = useId()
  // What each row's id is named by, for the controls it describes.
  const rowIds = useId()
  const resultsHeadingId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const pendingHeading = useRef<HTMLHeadingElement>(null)
  const resultsHeading = useRef<HTMLHeadingElement>(null)
  // Set by a decision, whose card goes with the focus it held once the requests are listed again.
  const refocus = useRef(false)
  // Set by the transfers this tab asked for: their results take the focus the dialog held.
  const focusResults = useRef(false)
  // The listing in force, which a page asked for under an earlier one must not be added to.
  const listing = useRef(0)
  // The workspaces a later page of the listing in force has read, by id: each is listed as that
  // page had it, not as asking for it by id found it before.
  const laterRead = useRef(new Set<string>())

  // The directory has caught up with a transfer once it lists the workspace under an owner other
  // than the one it was taken from: the guard on its row goes for good, so that a later transfer
  // back to that owner is not mistaken for the directory lagging.
  const retireMoved = (rows: AdminWorkspaceRecord[]) => onOutcomesChange((held) => {
    const caughtUp = rows.filter((row) => held.moved[row.id] && !sameOwner(held.moved[row.id].from, row.owner.id))
    if (caughtUp.length === 0) return held
    const moved = { ...held.moved }
    for (const row of caughtUp) delete moved[row.id]
    return { ...held, moved }
  })

  useEffect(() => {
    let stale = false
    const current = ++listing.current
    setFailed(false)
    setRequestsReady(false)
    setListed(false)
    setLookedUp({})
    laterRead.current = new Set()
    setLookupFailed(false)
    // A page still on its way belongs to the listing this one replaces, and is dropped, and so
    // is the cursor, which pages that listing: no more is offered until this one's first page.
    setLoadingMore(false)
    setNextCursor(undefined)
    admin.listWorkspaces(queryFor(filter)).then(
      (page) => {
        if (stale) return
        setWorkspaces(page.workspaces)
        setNextCursor(page.nextCursor)
        setListed(true)
        retireMoved(page.workspaces)
        // A workspace the open dialog asks about that this page leaves out is asked for by id:
        // it may only be on a later page, as it was.
        for (const { id, owner } of asking ?? []) {
          if (page.workspaces.some((workspace) => workspace.id === id)) continue
          findWorkspace(admin, id, owner.id).then(
            // A page read since lists it as it is now, which this, asked for before, does not.
            (found) => { if (!stale && !laterRead.current.has(id)) setLookedUp((held) => ({ ...held, [id]: found ?? null })) },
            (err: unknown) => {
              if (stale) return
              // Not the same as finding none: it is not known, and the dialog offers to try again.
              logRpcFailure('Failed to look up a workspace being transferred:', err)
              setLookupFailed(true)
            },
          )
        }
        // One the filter leaves out is asked for by id: under its new owner it may never be
        // listed here, and would keep its guard for a later transfer back to find.
        for (const id of Object.keys(moved)) {
          if (page.workspaces.some((workspace) => workspace.id === id)) continue
          findWorkspace(admin, id, moved[id]?.to).then(
            (found) => { if (!stale && found) retireMoved([found]) },
            (err: unknown) => logRpcFailure('Failed to look up a transferred workspace:', err),
          )
        }
      },
      (err: unknown) => {
        if (stale) return
        logRpcFailure('Failed to list the deployment’s workspaces:', err)
        setFailed(true)
      },
    )
    // The workspaces show without the requests: a failure to list those is said where the ones
    // waiting would be.
    admin.listContentAccessRequests().then(
      (answered) => {
        if (stale) return
        setRequests(answered)
        setRequestsFailed(false)
        setRequestsReady(true)
      },
      (err: unknown) => {
        if (stale) return
        logRpcFailure('Failed to list the requests waiting on workspaces:', err)
        // Said above the list, with a retry. Nothing can be transferred until it succeeds: a
        // workspace held for someone would otherwise be given to another unseen.
        setRequests([])
        setRequestsFailed(true)
      },
    )
    return () => {
      stale = true
      // Unless a newer listing began meanwhile, none is in force until the next begins.
      if (listing.current === current) listing.current++
    }
  }, [admin, filter, loads, settled])

  // The dialog goes as its results show, and the row that opened it stops offering a transfer, so
  // the focus it would return to is gone. Once the dialog has given focus back.
  useEffect(() => {
    if (!focusResults.current || results === null) return
    focusResults.current = false
    const frame = requestAnimationFrame(() => resultsHeading.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [results])

  useEffect(() => {
    if (role.of === admin) return
    let stale = false
    setRoleFailed(false)
    admin.getSettings().then(
      (view) => { if (!stale) setRole({ of: admin, superAdmin: view.superAdmin }) },
      (err: unknown) => {
        if (stale) return
        logRpcFailure('Failed to read whether the admin is a super admin:', err)
        setRoleFailed(true)
      },
    )
    return () => { stale = true }
    // Asked again with the lists, which is what the dialog's Try again reads again.
  }, [admin, loads])

  // Once both lists have answered, a guard on a workspace a transfer carried out after the
  // guard's own gave back to the owner listed is taken out for good: the directory is right,
  // and the guard is not to come back into force once the deployment forgets those requests.
  // Where that transfer is only held for them, the request does not say whether they have taken
  // it, so the workspace is read again by id: the directory listing them still, after that
  // approval, is what says they have.
  useEffect(() => {
    if (!requestsReady || !listed || !workspaces) return
    // Whether a transfer approved after the guard on `row` was to the owner it is listed under:
    // carried out as it was approved, or else `unsettled`, which is held for them or one whose
    // answer never came, and may have been carried out.
    const returnApproved = (guard: TransferOutcomes['moved'][string] | undefined, row: AdminWorkspaceRecord, unsettled: boolean) =>
      guard !== undefined && sameOwner(guard.from, row.owner.id) && requests.some((made) =>
        made.workspaceId === row.id && made.transfer !== undefined &&
        (unsettled
          ? made.state === 'failed' || (made.state === 'approved' && made.transfer.completed === false)
          : made.state === 'approved' && made.transfer.completed === true) &&
        decidedAt(made) > guard.at && sameOwner(made.transfer.newOwner, row.owner.id))
    const retire = (rows: AdminWorkspaceRecord[], fresh: boolean) => onOutcomesChange((held) => {
      const returned = rows.filter((row) => returnApproved(held.moved[row.id], row, false) ||
        (fresh && returnApproved(held.moved[row.id], row, true)))
      if (returned.length === 0) return held
      const kept = { ...held.moved }
      for (const row of returned) delete kept[row.id]
      return { ...held, moved: kept }
    })
    retire(workspaces, false)
    let stale = false
    for (const row of workspaces.filter((listedRow) => returnApproved(moved[listedRow.id], listedRow, true))) {
      findWorkspace(admin, row.id, row.owner.id).then(
        (found) => {
          if (stale || !found) return
          // The list shows it as found: under another owner still, a row left under the owner
          // the guard held would offer a transfer from someone who no longer has it.
          setLookedUp((held) => ({ ...held, [found.id]: found }))
          retireMoved([found])
          retire([found], true)
        },
        (err: unknown) => logRpcFailure('Failed to look up a transferred workspace:', err),
      )
    }
    return () => { stale = true }
    // retireMoved only reads what it is given.
  }, [admin, requestsReady, listed, workspaces, requests, moved, onOutcomesChange])

  // A decision's card goes once the requests are listed again, and the focus its button held with
  // it: the next card's place takes it, or the tab's heading when no transfer waits any more.
  useEffect(() => {
    if (!refocus.current) return
    refocus.current = false
    if (document.activeElement === null || document.activeElement === document.body) {
      (pendingHeading.current ?? heading.current)?.focus()
    }
  }, [requests])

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

  // Lists again from the first page. The rows stay while it loads, but not the cursor, which pages
  // the listing being replaced.
  const reload = () => {
    setSelectedIds(new Set())
    setNextCursor(undefined)
    setLoads((n) => n + 1)
  }

  const loadMore = async () => {
    if (nextCursor === undefined) return
    const current = listing.current
    setLoadingMore(true)
    try {
      const page = await admin.listWorkspaces(queryFor(filter, nextCursor))
      // A search or a reload began meanwhile: this page belongs to the listing it replaced.
      if (listing.current !== current) return
      setWorkspaces((held) => [...held ?? [], ...page.workspaces])
      // The page is newer than anything asked for by id before it, which it replaces.
      for (const { id } of page.workspaces) laterRead.current.add(id)
      setLookedUp((held) => Object.fromEntries(Object.entries(held).filter(([id]) => !laterRead.current.has(id))))
      retireMoved(page.workspaces)
      setNextCursor(page.nextCursor)
    } catch (err) {
      if (listing.current !== current) return
      logRpcFailure('Failed to list more of the deployment’s workspaces:', err)
      toasts.add({ title: 'Couldn’t load more workspaces', description: rpcFailureDescription(err), variant: 'error' })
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
  // A workspace the server confirmed as transferred, which the directory has yet to list under
  // its new owner: the row says so rather than offer it again from an owner it has left.
  const movedTo = (workspace: AdminWorkspaceRecord) => {
    const guard = moved[workspace.id]
    return guard && sameOwner(guard.from, workspace.owner.id) ? guard.to : undefined
  }
  // A workspace with a request waiting can't be put in a transfer; one held for a new owner can.
  const blocked = (workspace: AdminWorkspaceRecord) => !roleKnown || !requestsReady || !listed || inFlight > 0 ||
    requestsOf(workspace, requests).waiting !== undefined || movedTo(workspace) !== undefined
  const selectable = shown.filter((workspace) => !blocked(workspace))
  const selected = selectable.filter((workspace) => selectedIds.has(workspace.id))
  const pending = requests.filter((request) => request.transfer !== undefined && request.state === 'pending')
  // `workspace` as the directory has it now: its row in the listing, or what asking for it by
  // id found where the listing leaves it out; null where it has none, undefined until it answers.
  const rowOf = ({ id }: AdminWorkspaceRecord) => (lookedUp[id] !== undefined ? lookedUp[id] : shown.find((row) => row.id === id))

  // Who the workspace a pending request is for is already held for, as its row says.
  // Read from the requests alone, as the workspace may be in no listing shown.
  const heldFor = ({ workspaceId, workspaceOwner }: AdminContentRequest) =>
    requestsOf({ id: workspaceId, title: '', owner: { id: workspaceOwner, name: '' } }, requests).held?.transfer?.newOwner

  const toggle = (id: string) => {
    setHint(false)
    setSelectedIds((ids) => {
      const next = new Set(ids)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }
  const toggleAll = () => {
    setHint(false)
    setSelectedIds(selected.length === selectable.length
      ? new Set()
      : new Set(selectable.map((workspace) => workspace.id)))
  }

  // `held` says a transfer is known to wait for its new owner, whom the link is then for.
  const copyLink = async ({ id, title }: AdminWorkspaceRecord, held: boolean) => {
    const link = `${window.location.origin}/workspace/${id}`
    const copied = await copyToClipboard(link)
    // A toast cuts an address short and cannot be selected from: it is written out in the row.
    if (!copied) setUncopied((held) => new Set(held).add(id))
    toasts.add(copied
      ? {
        title: `Copied the link to ${title || 'Untitled'}`,
        description: held
          ? 'Send it to the new owner to open.'
          : 'The last transfer was not confirmed. Check that one is waiting for its new owner before sending it.',
        variant: 'success',
      }
      : { title: 'Couldn’t copy the link', description: 'It is shown beside the workspace, to select and copy.', variant: 'error' })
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
  const requestTransfers = async (
    chosen: AdminWorkspaceRecord[], { newOwner, keepPreviousOwner, reason }: TransferRequest,
  ): Promise<string | undefined> => {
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
      found = await Promise.all(chosen.map(({ id, owner }) => findWorkspace(admin, id, owner.id)))
    } catch (err) {
      // Not known, so nothing is sent: the dialog says so, and keeps what is written to ask again.
      logRpcFailure('Failed to look up a workspace being transferred:', err)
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
    } catch (err) {
      if (listing.current !== current) return undefined
      logRpcFailure('Failed to list the requests waiting on workspaces:', err)
      setRequests([])
      setRequestsFailed(true)
      setRequestsReady(false)
      return undefined
    }
    // The tab listed again while this was read, or was left: what the dialog shows now is newer
    // than what this compared, so nothing is sent, and the dialog is the admin's to read again.
    if (listing.current !== current) {
      setChanged('changed')
      return undefined
    }
    if (waits(latest) !== waits(requests)) {
      setRequests(latest)
      confirmed.current = waits(latest)
      setChanged('changed')
      return undefined
    }
    // A transfer the server has carried out since takes a workspace from the owner the dialog
    // shows, which the directory may not list yet: none of the batch is sent, and the dialog
    // says which can no longer be transferred.
    // They are read from the latest back. A completed one leaves the workspace its new owner's.
    // A held one says nothing of whether it has been opened, so the workspace is then either
    // side's. One whose answer never came settles the matter only where it would have given
    // the workspace to the owner shown, who then may have it; where it was to someone else,
    // what came before it still says whether they had left.
    const leftAsOf = (from: AdminContentRequest[], of = chosen) => of.flatMap((workspace) => {
      const shown = workspace.owner.id
      const known = from
        .filter((made) => made.workspaceId === workspace.id && made.transfer !== undefined &&
          (made.state === 'failed' || (made.state === 'approved' && made.transfer.completed !== undefined)))
        .toSorted((a, b) => decidedAt(b) - decidedAt(a))
      for (const made of known) {
        const { newOwner: to, completed } = made.transfer!
        if (sameOwner(to, shown)) return []
        if (made.state === 'failed') continue
        if (!completed && sameOwner(made.workspaceOwner, shown)) return []
        return [[workspace.id, { from: shown, to: completed ? to : made.workspaceOwner, at: decidedAt(made) }] as const]
      }
      return []
    })
    const left = leftAsOf(latest)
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
    if (left.length > 0) {
      setRequests(latest)
      onOutcomesChange((held) => ({ ...held, moved: { ...held.moved, ...Object.fromEntries(left) } }))
      return undefined
    }
    setChanged(false)
    const came: TransferResult[] = []
    // When each request the server took was approved, by workspace: what a guard is dated by.
    const approvedAt: Record<string, number> = {}
    onOutcomesChange((held) => ({ ...held, inFlight: chosen.length }))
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
          if (waitsOn(now) !== waitsOn(latest) || leftAsOf(now, [workspace]).length > 0) {
            unattempted = OWNER_CHANGED
            break
          }
        } catch (err) {
          logRpcFailure('Failed to list the requests waiting on workspaces:', err)
          unattempted = 'Not attempted: what is waiting on these workspaces could not be read again. Check them, then ask again.'
          break
        }
      }
      try {
        // Naming the owner the dialog showed: one that changed hands meanwhile is refused.
        const request = await admin.requestOwnershipTransfer(
          workspace.id, newOwner, keepPreviousOwner, reason, workspace.owner.id)
        came.push(resultOf(workspace, request, request.transfer?.newOwner ?? newOwner))
        approvedAt[workspace.id] = decidedAt(request)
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
      } catch (err) {
        const code = getAdminGrantErrorCode(err) ?? getAdminAccessErrorCode(err)
        if (code === ADMIN_GRANT_ERROR_CODES.newOwnerNotFound && came.length === 0 && err instanceof Error) {
          // Nothing was asked for, so nothing is under way: the dialog stays, to name another.
          onOutcomesChange((held) => ({ ...held, inFlight: 0 }))
          return err.message
        }
        // A refusal the server names changed nothing. Anything else is a reply that never came:
        // the server goes on with a request it took, so the transfer may have gone through.
        if (code === undefined) logRpcFailure('Failed to request an ownership transfer:', err)
        came.push({
          workspace, newOwner, failed: true, owned: false,
          text: code !== undefined ? `Not transferred: ${rpcFailureDescription(err) ?? 'it was refused.'}`
            : err instanceof TypeError ? NOT_TAKEN : LOST_REPLY,
        })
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
    for (const workspace of chosen.slice(came.length)) {
      came.push({ workspace, newOwner, failed: true, owned: false, text: unattempted })
    }
    setAsking(null)
    focusResults.current = true
    onOutcomesChange((held) => ({
      results: came,
      inFlight: 0,
      settled: held.settled + 1,
      moved: {
        ...held.moved,
        ...Object.fromEntries(came.filter((result) => result.owned)
          .map(({ workspace, newOwner: to }) =>
            [workspace.id, { from: workspace.owner.id, to, at: approvedAt[workspace.id] ?? Date.now() }])),
      },
    }))
    toasts.add(resultsToast(came))
    reload()
    return undefined
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold text-kumo-strong">Workspaces</h2>
        <p className="text-sm text-kumo-subtle mt-0.5">
          The workspaces the deployment&rsquo;s directory lists, by owner: their titles and owners,
          never their content. An older workspace is listed once someone has opened it again, so a
          search that finds none does not show an owner has none. Transferring one gives it a new
          owner, once a super admin asks for it or approves it.
        </p>
      </div>

      {results !== null && (
        <section className={CARD} aria-labelledby={resultsHeadingId}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 ref={resultsHeading} id={resultsHeadingId} tabIndex={-1} className="text-lg font-semibold text-kumo-strong">
              Last transfer
            </h3>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                // The card goes, and the focus its button held with it.
                heading.current?.focus()
                onOutcomesChange((held) => ({ ...held, results: null }))
              }}
            >
              Dismiss
            </Button>
          </div>
          <ul className="mt-4 space-y-3">
            {results.map(({ workspace, text, failed: needsAttention }) => (
              <li key={workspace.id}>
                <span className="block text-sm text-kumo-default break-words">{workspace.title || 'Untitled'}</span>
                <span className="block font-mono text-xs text-kumo-subtle break-all">{workspace.id}</span>
                <span className={`block text-sm break-words ${needsAttention ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>
                  {text}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {inFlight > 0 && asking === null && (
        <section className={CARD}>
          <p role="status" className="text-sm text-kumo-subtle">
            Asking to transfer {inFlight} {inFlight === 1 ? 'workspace' : 'workspaces'}. No other can be
            asked for until each has answered; what came of them shows here then.
          </p>
        </section>
      )}

      {roleFailed && (
        <section className={CARD}>
          <p role="alert" className="text-sm text-kumo-danger">
            Couldn’t check whether you are a super admin, so no transfer can be asked for here
            until that loads.
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-3"
            onClick={() => {
              // The card goes once it loads, and the focus its button held with it.
              heading.current?.focus()
              reload()
            }}
          >
            Try again
          </Button>
        </section>
      )}

      {requestsFailed && (
        <section className={CARD}>
          <p role="alert" className="text-sm text-kumo-danger">
            Couldn’t load which transfers are waiting, so none can be approved, denied or asked for
            here until it loads.
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-3"
            onClick={() => {
              // The card goes once it loads, and the focus its button held with it.
              heading.current?.focus()
              reload()
            }}
          >
            Retry
          </Button>
        </section>
      )}

      {pending.length > 0 && (
        <section className={CARD} aria-labelledby={pendingHeadingId}>
          <h3 ref={pendingHeading} id={pendingHeadingId} tabIndex={-1} className="text-lg font-semibold text-kumo-strong">
            Transfers waiting for approval
          </h3>
          <ul className="mt-4 space-y-3">
            {pending.map((request) => (
              <li key={request.id} className="rounded-lg border border-kumo-line p-4">
                <p className="text-sm font-semibold text-kumo-default break-words">
                  {request.workspaceTitle || 'Untitled'}: {request.workspaceOwner} to {request.transfer?.newOwner}
                </p>
                <p className="font-mono text-xs text-kumo-subtle break-all">{request.workspaceId}</p>
                <p className="mt-1 text-sm text-kumo-subtle break-words">
                  {request.transfer?.keepPreviousOwner
                    ? 'The previous owner is to stay as a collaborator who can edit.'
                    : 'The previous owner is to lose access.'}{' '}
                  Requested by {request.requestedBy}: {request.reason}
                </p>
                <RequestDecision
                  admin={admin}
                  request={request}
                  userId={userId}
                  approvable
                  replaces={heldFor(request)}
                  superAdmin={superAdmin}
                  onDecided={(approved) => {
                    refocus.current = true
                    // Through what the admin page keeps, so that the tab lists again if it was
                    // left and come back to while the decision was on its way.
                    // The owner it left is the request's: the directory's row may be older or
                    // newer than the queue, and gives that owner's whole id only where it is theirs.
                    const listedOwner = shown.find((workspace) => workspace.id === request.workspaceId)?.owner.id
                    const from = listedOwner !== undefined && sameOwner(request.workspaceOwner, listedOwner)
                      ? listedOwner : undefined
                    onOutcomesChange((held) => transferDecided(held, approved, from))
                    reload()
                  }}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className={CARD} aria-label="Workspaces">
        <form
          className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
          role="search"
          aria-label="Filter workspaces"
          onSubmit={(event) => {
            event.preventDefault()
            // The rows shown answer the filter being replaced, so nothing can be selected,
            // transferred or paged from them while the new one's first page is on its way.
            setSelectedIds(new Set())
            setWorkspaces(null)
            setNextCursor(undefined)
            setFilter({ owner: draft.owner.trim(), query: draft.query.trim() })
          }}
        >
          <Input
            label="Owner"
            placeholder="name@company.com"
            value={draft.owner}
            onChange={(event) => setDraft({ ...draft, owner: event.target.value })}
          />
          <Input
            label="Search"
            placeholder="Launch tracker"
            value={draft.query}
            onChange={(event) => setDraft({ ...draft, query: event.target.value })}
          />
          <div className="flex gap-2">
            <Button type="submit" variant="secondary">Search</Button>
            {/* Lists again as things stand: a request that held a workspace up may have ended. */}
            <Button type="button" variant="secondary" icon={ArrowsClockwise} aria-label="Refresh" onClick={reload} />
          </div>
        </form>

        <div className="mt-4 flex min-h-9 flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-kumo-subtle" aria-live="polite">
            {workspaces === null
              ? 'Loading…'
              : selected.length === 0
                ? `${shown.length}${nextCursor === undefined ? '' : '+'} ${shown.length === 1 ? 'workspace' : 'workspaces'}`
                : `${selected.length} of ${shown.length} selected`}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {hint && (
              <p role="alert" className="text-sm text-kumo-danger">Select the workspaces to transfer first.</p>
            )}
            <Button
              variant="primary"
              size="sm"
              icon={ArrowsLeftRight}
              disabled={!roleKnown || !requestsReady || !listed || inFlight > 0}
              onClick={() => {
                if (selected.length === 0) setHint(true)
                else ask(selected)
              }}
            >
              {selected.length === 0 ? 'Transfer ownership' : `Transfer ${selected.length} selected`}
            </Button>
          </div>
        </div>

        {failed && (
          <div className="py-8 text-center">
            <p role="alert" className="text-sm text-kumo-danger">Couldn’t load the workspaces.</p>
            <Button variant="secondary" size="sm" className="mt-3" onClick={reload}>Retry</Button>
          </div>
        )}
        {workspaces === null && !failed && (
          <div className="flex justify-center py-12"><Loader size="lg" /></div>
        )}
        {workspaces !== null && !failed && (
          <div className="mt-2 overflow-x-auto">
            <Table>
              <Table.Header className="whitespace-nowrap">
                <Table.Row>
                  <Table.CheckHead
                    checked={selectable.length > 0 && selected.length === selectable.length}
                    indeterminate={selected.length > 0 && selected.length < selectable.length}
                    disabled={selectable.length === 0}
                    onCheckedChange={toggleAll}
                    label="Select every workspace shown"
                  />
                  <Table.Head>Workspace</Table.Head>
                  <Table.Head>Owner</Table.Head>
                  <Table.Head>Last active</Table.Head>
                  <Table.Head><span className="sr-only">Actions</span></Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {shown.length === 0 && (
                  <Table.Row>
                    <Table.Cell colSpan={5} className="py-8 text-center text-kumo-subtle">
                      {filter.owner || filter.query
                        ? 'The directory lists no workspace that matches. One not opened in a long time may be missing.'
                        : 'The directory lists no workspaces yet.'}
                    </Table.Cell>
                  </Table.Row>
                )}
                {shown.map((workspace) => {
                  const { waiting: waitingRequest, held, unconfirmed } = requestsOf(workspace, requests)
                  const waiting = waitingRequest !== undefined
                  const moved = movedTo(workspace)
                  const unavailable = blocked(workspace)
                  const title = workspace.title || 'Untitled'
                  return (
                    <Table.Row key={workspace.id}>
                      <Table.CheckCell
                        checked={selectedIds.has(workspace.id) && !unavailable}
                        disabled={unavailable}
                        onCheckedChange={() => toggle(workspace.id)}
                        // With its id, which alone tells apart two of one title and owner.
                        label={`Select ${title}, ${workspace.id}`}
                      />
                      <Table.Cell>
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm text-kumo-default break-words">{title}</span>
                          {waiting && (
                            <Badge variant="info">
                              {waitingRequest.transfer ? 'Transfer pending' : 'Content request pending'}
                            </Badge>
                          )}
                          {held && (
                            <Badge variant="orange">Waiting for {held.transfer?.newOwner} to open it by {formatFullTimestamp(new Date(heldUntil(held)))}</Badge>
                          )}
                          {unconfirmed && <Badge variant="orange">Last transfer not confirmed</Badge>}
                          {(held ?? unconfirmed) && (!requestsReady || !listed) && (
                            <span role="status" className="text-xs text-kumo-subtle">Checking who it waits for…</span>
                          )}
                          {moved !== undefined && <Badge variant="info">Transferred to {moved}</Badge>}
                        </span>
                        <span id={`${rowIds}-${workspace.id}`} className="block font-mono text-xs text-kumo-subtle break-all">{workspace.id}</span>
                      </Table.Cell>
                      <Table.Cell>
                        <span className="block text-sm text-kumo-default">{workspace.owner.name}</span>
                        {workspace.owner.name !== workspace.owner.id && (
                          <span className="block text-xs text-kumo-subtle break-all">{workspace.owner.id}</span>
                        )}
                      </Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-sm text-kumo-subtle">
                        {workspace.lastActive
                          ? (
                            <time dateTime={workspace.lastActive.toISOString()}>
                              {formatFullTimestamp(workspace.lastActive)}
                            </time>
                          )
                          : 'Not yet'}
                      </Table.Cell>
                      <Table.Cell className="text-right">
                        {/* Its new owner does not list it until it is theirs, and the admin may
                            not either: its address, with no share key, is the way to it. Offered
                            too where the last approval is not confirmed: a transfer may be held
                            all the same, that one or one before it, and the address is the same
                            whoever it is held for. */}
                        {(held ?? unconfirmed) && (
                          <Button
                            variant="secondary"
                            size="sm"
                            className="mr-2"
                            aria-label={`${held ? 'Copy handoff link' : 'Copy workspace link'} for ${title}`}
                            // Who it waits for, or whose it is, is being read again: the
                            // recipient shown may have been replaced, or have taken it.
                            disabled={!requestsReady || !listed}
                            onClick={() => void copyLink(workspace, held !== undefined)}
                          >
                            {held ? 'Copy handoff link' : 'Copy workspace link'}
                          </Button>
                        )}
                        {(held ?? unconfirmed) && uncopied.has(workspace.id) && requestsReady && listed && (
                          <Input
                            readOnly
                            size="sm"
                            className="mt-2 w-full font-mono"
                            aria-label={`Link to ${title}`}
                            value={`${window.location.origin}/workspace/${workspace.id}`}
                            onFocus={(event) => event.currentTarget.select()}
                          />
                        )}
                        {!unavailable && (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Transfer ${title}`}
                            aria-describedby={`${rowIds}-${workspace.id}`}
                            onClick={() => ask([workspace])}
                          >
                            Transfer
                          </Button>
                        )}
                      </Table.Cell>
                    </Table.Row>
                  )
                })}
              </Table.Body>
            </Table>
            {nextCursor !== undefined && (
              <div className="mt-4 flex justify-center">
                <Button variant="secondary" size="sm" loading={loadingMore} onClick={() => void loadMore()}>
                  Load more
                </Button>
              </div>
            )}
          </div>
        )}
      </section>

      {asking !== null && (
        <TransferOwnershipDialog
          workspaces={asking}
          heldFor={Object.fromEntries(asking.flatMap((workspace): [string, string | null][] => {
            const { held, unconfirmed } = requestsOf(workspace, requests)
            const recipient = held?.transfer?.newOwner
            return recipient !== undefined ? [[workspace.id, recipient]] : unconfirmed ? [[workspace.id, null]] : []
          }))}
          // Not known either while one the listing leaves out is being asked for by id.
          unconfirmed={!roleKnown || !requestsReady || !listed || asking.some((workspace) => rowOf(workspace) === undefined)}
          // Offered once a read has failed, not while one is on its way.
          onRetry={requestsFailed || failed || lookupFailed || roleFailed ? () => setLoads((n) => n + 1) : undefined}
          // One a request came to wait on, or that changed hands, here or as the directory now
          // has it, since the dialog opened: under another owner, or not at all.
          ineligible={new Set(asking.filter((workspace) =>
            requestsOf(workspace, requests).waiting !== undefined || movedTo(workspace) !== undefined ||
            (listed && rowOf(workspace) !== undefined && rowOf(workspace)?.owner.id !== workspace.owner.id))
            .map((workspace) => workspace.id))}
          changed={changed === 'changed'}
          unchecked={changed === 'unchecked'}
          superAdmin={superAdmin}
          onCancel={() => {
            setAsking(null)
            setChanged(false)
          }}
          onRequest={(request) => requestTransfers(asking, request)}
        />
      )}
    </div>
  )
}
