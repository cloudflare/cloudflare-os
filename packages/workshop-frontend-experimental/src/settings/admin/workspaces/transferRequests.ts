import {
  ADMIN_TRANSFER_LIFETIME_SECONDS,
  MAX_ADMIN_AUDIT_ARG_LENGTH,
  type AdminContentRequest,
  type AdminWorkspacePage,
  type AdminWorkspaceQuery,
  type AdminWorkspaceRecord,
} from '@gadgets/workshop-shared/api'

/** How many workspaces one page of the list holds. */
export const WORKSPACE_PAGE_SIZE = 50

/** What the list is narrowed to: an owner's canonical id, and words of an id, a title or an owner. */
export type WorkspaceFilter = { owner: string; query: string }

/** The query for a page of the list under `filter`: its first, or the one after `cursor`. */
export const workspaceQuery = ({ owner, query }: WorkspaceFilter, cursor?: string): AdminWorkspaceQuery => ({
  ...(owner && { owner }),
  ...(query && { query }),
  ...(cursor !== undefined && { cursor }),
  limit: WORKSPACE_PAGE_SIZE,
})

/**
 * Whether `stored`, an owner id as a request keeps it, is `id`, as the directory lists it: a
 * request keeps an id over MAX_ADMIN_AUDIT_ARG_LENGTH as its start, an ellipsis and a digest.
 */
export const sameOwner = (stored: string, id: string) => stored === id ||
  (id.length > MAX_ADMIN_AUDIT_ARG_LENGTH && stored.includes('…#') &&
    id.startsWith(stored.slice(0, stored.lastIndexOf('…#'))))

/**
 * What is under way for a workspace, of the admins' requests for it: one `waiting` for a super
 * admin, or for the workspace's answer to an approval, during which the server takes no other
 * request for it, whether it asks to transfer the workspace or to read its content; a transfer
 * `held` for a new owner who has not opened the workspace yet, which only a later approval
 * replaces; and the latest approval where its answer never came (`unconfirmed`), after which who
 * the workspace is held for, if anyone, is not known.
 */
export type RequestsUnderWay = {
  waiting?: AdminContentRequest
  held?: AdminContentRequest
  unconfirmed?: AdminContentRequest
}

/** When a request was approved, or made, where it has not been: what orders a workspace's approvals. */
export const decidedAt = (request: AdminContentRequest) => (request.resolvedAt ?? request.requestedAt).getTime()

/**
 * Until when a transfer held for its new owner lets them take the workspace by opening it: for
 * ADMIN_TRANSFER_LIFETIME_SECONDS from its approval, which is not the request's own `expiresAt`.
 */
export const heldUntil = (request: AdminContentRequest) => decidedAt(request) + ADMIN_TRANSFER_LIFETIME_SECONDS * 1000

/** What is under way for `workspace`, as `requests`, every request the deployment still keeps, say, as of `now`. */
export const requestsOf = (workspace: AdminWorkspaceRecord, requests: readonly AdminContentRequest[], now = Date.now()): RequestsUnderWay => {
  const made = requests.filter((request) => request.workspaceId === workspace.id)
  const waiting = made.find((request) => request.state === 'pending' ||
    (request.state === 'approved' && request.grantId === undefined && request.transfer?.completed === undefined))
  // The latest approval the workspace answered is the one it acted on, unless a later one failed
  // without its answer being known. Latest by when it was approved: a request made earlier can
  // reach the server, and be approved, after one made later.
  const decided = made
    .filter((request) => request.transfer !== undefined &&
      (request.state === 'failed' || (request.state === 'approved' && request.transfer.completed !== undefined)))
    .toSorted((a, b) => decidedAt(b) - decidedAt(a))[0] as AdminContentRequest | undefined
  // A transfer held for an owner the workspace has since left is over.
  if (!decided || !sameOwner(decided.workspaceOwner, workspace.owner.id)) return { ...(waiting && { waiting }) }
  return {
    ...(waiting && { waiting }),
    // One whose new owner did not open the workspace in time is over too.
    ...(decided.state === 'failed' ? { unconfirmed: decided } : !decided.transfer?.completed && now < heldUntil(decided) && { held: decided }),
  }
}

/**
 * Who a transfer of the workspace `pending` asks about is held for, which approving it replaces:
 * read from the requests alone, as the workspace may be in no listing shown.
 */
export const replacedBy = (pending: AdminContentRequest, requests: readonly AdminContentRequest[]) =>
  requestsOf({ id: pending.workspaceId, title: '', owner: { id: pending.workspaceOwner, name: '' } }, requests).held?.transfer?.newOwner

/** The address a workspace is opened at, with no share key: what its new owner is sent. */
export const handoffLink = (workspaceId: string, origin: string) => `${origin}/workspace/${workspaceId}`

/** What came of asking to transfer one workspace. */
export type TransferResult = {
  workspace: AdminWorkspaceRecord
  /** What happened, in a sentence. */
  text: string
  /** It may not have gone through, or did not: the admin has something to check or redo. */
  failed: boolean
}

/**
 * What the Workspaces part remembers of the transfers asked for through it, which the settings
 * page keeps for the visit so that a look at another part does not lose it.
 */
export type TransferOutcomes = {
  /** A result per workspace of the last transfers asked for, until dismissed. */
  results: TransferResult[] | null
  /**
   * The workspaces the server confirmed as transferred, by id, with the owner each was taken
   * from: one is held out of another transfer for as long as the directory still lists it under
   * that owner. `at` is when the transfer that took it was approved, or was last known of: only
   * a transfer carried out after it can show the directory right to list that owner again.
   */
  moved: Record<string, { from: string; to: string; at: number }>
  /** How many workspaces the transfers being asked for now cover, or 0: no others are asked for until they end. */
  inFlight: number
  /** How many transfers and decisions have settled, for the parts that list them to load again. */
  settled: number
  /**
   * What came of the last transfer or decision, in a line, as there are no toasts: said above the
   * list, on coming back to the part too. `ofResults` where it is said of `results`, which it
   * goes with when they are dismissed.
   */
  said: { text: string; failed: boolean; ofResults?: boolean } | null
  /** What came of the last decision made in the Audit part, in a line, said above its log: kept here too, so that it is said on coming back to that part. */
  auditSaid: { text: string; failed: boolean } | null
}

/** Before any transfer has been asked for. */
export const NO_TRANSFER_OUTCOMES: TransferOutcomes = { results: null, moved: {}, inFlight: 0, settled: 0, said: null, auditSaid: null }

/**
 * What is remembered once a decision on a request has settled, wherever it was made: the lists
 * are to be read again, and a workspace that changed hands as it was approved is held out of
 * another transfer while the directory still lists it under `from`, the owner it left, which is
 * the request's unless the caller has the directory's whole id for that same owner.
 */
export const transferDecided = (held: TransferOutcomes, approved?: AdminContentRequest, from = approved?.workspaceOwner): TransferOutcomes => {
  const settled = { ...held, settled: held.settled + 1 }
  if (!approved?.transfer?.completed || from === undefined) return settled
  return { ...settled, moved: { ...held.moved, [approved.workspaceId]: { from, to: approved.transfer.newOwner, at: decidedAt(approved) } } }
}

/**
 * `held` without the guard on each of `rows` that the directory now lists under an owner other
 * than the one it was taken from: it has caught up, and a later transfer back to that owner is
 * not to be mistaken for it lagging.
 */
export const retireMoved = (held: TransferOutcomes, rows: readonly AdminWorkspaceRecord[]): TransferOutcomes => {
  const caughtUp = rows.filter((row) => held.moved[row.id] && !sameOwner(held.moved[row.id]!.from, row.owner.id))
  if (caughtUp.length === 0) return held
  const moved = { ...held.moved }
  for (const row of caughtUp) delete moved[row.id]
  return { ...held, moved }
}

/** Who `workspace` was confirmed as transferred to, while the directory still lists it under the owner it left. */
export const movedTo = (moved: TransferOutcomes['moved'], workspace: AdminWorkspaceRecord) => {
  const guard = moved[workspace.id]
  return guard && sameOwner(guard.from, workspace.owner.id) ? guard.to : undefined
}

// Whether a transfer approved after `guard`'s own, as `requests` say, was to the owner `row` is
// listed under, the one the guard says it left: carried out as it was approved, or else
// `unsettled`, which is held for them or one whose answer never came, and may have been carried out.
const returnApproved = (guard: TransferOutcomes['moved'][string] | undefined, row: AdminWorkspaceRecord, requests: readonly AdminContentRequest[], unsettled: boolean) =>
  guard !== undefined && sameOwner(guard.from, row.owner.id) && requests.some((request) =>
    request.workspaceId === row.id && request.transfer !== undefined &&
    (unsettled
      ? request.state === 'failed' || (request.state === 'approved' && request.transfer.completed === false)
      : request.state === 'approved' && request.transfer.completed === true) &&
    decidedAt(request) > guard.at && sameOwner(request.transfer.newOwner, row.owner.id))

/**
 * Those of `rows` under a guard that a transfer approved after the guard's own holds for the
 * owner the directory lists, or would have given them had its answer come: a request stays held
 * once that owner has taken the workspace, and stays failed where it was carried out unheard,
 * so only the directory, read again by id, says whether it is theirs (see retireReturned()).
 */
export const heldReturns = (moved: TransferOutcomes['moved'], rows: readonly AdminWorkspaceRecord[], requests: readonly AdminContentRequest[]) =>
  rows.filter((row) => returnApproved(moved[row.id], row, requests, true))

/**
 * `held` without the guard on each of `rows` that a transfer the server carried out after the
 * guard's own, as `requests` say, gave back to the owner the directory lists it under: it has
 * come back to them, and the directory is right. Taken out for good, so that it does not come
 * back into force once the deployment forgets those requests. `rows` that are `fresh`, read by
 * id after `requests` were, show as much of a transfer only held for that owner, or one to
 * them whose answer never came: they have it.
 */
export const retireReturned = (held: TransferOutcomes, rows: readonly AdminWorkspaceRecord[], requests: readonly AdminContentRequest[], fresh = false): TransferOutcomes => {
  const returned = rows.filter((row) => returnApproved(held.moved[row.id], row, requests, false) ||
    (fresh && returnApproved(held.moved[row.id], row, requests, true)))
  if (returned.length === 0) return held
  const moved = { ...held.moved }
  for (const row of returned) delete moved[row.id]
  return { ...held, moved }
}

/** What an approved transfer the workspace answered came to, with the way to finish one it holds. */
export const transferOutcomeText = (request: AdminContentRequest, origin: string): string | undefined => {
  const { state, transfer, workspaceId } = request
  if (state !== 'approved' || transfer?.completed === undefined) return undefined
  return transfer.completed
    ? `${transfer.newOwner} now owns it.`
    // Said of the approval, not of now: what it held the workspace for can be replaced.
    : `As it was approved it was held for ${transfer.newOwner}: theirs once they open it and confirm their accounts, within ${ADMIN_TRANSFER_LIFETIME_SECONDS / 3600} hours. ` +
      'A decision under way in it holds the change up, so if it is still not theirs after that, they open it again. ' +
      'A later approval replaces this one, so see who its row in Workspaces waits for before sending the link. ' +
      `It is not in their list until then, so send them its link: ${handoffLink(workspaceId, origin)}`
}

/** What a request the server took came to, for `workspace`. */
export const resultOf = (workspace: AdminWorkspaceRecord, request: AdminContentRequest, origin: string): TransferResult & { owned: boolean } => {
  const result = (text: string, failed = false, owned = false) => ({ workspace, text, failed, owned })
  switch (request.state) {
    case 'pending': return result('Submitted for a super admin to approve.')
    case 'denied': return result('Not transferred: another admin denied the request.', true)
    case 'expired': return result(`Not transferred: the request ran out. ${request.error ?? ''}`.trim(), true)
    // A workspace's refusal, or an answer that never came, after which it may have changed hands.
    case 'failed': return result(`Not confirmed: ${request.error ?? 'the workspace gave no answer.'}`, true)
    case 'approved': return request.transfer?.completed === undefined
      ? result('Approved. The workspace has not answered yet.')
      : result(transferOutcomeText(request, origin) ?? '', false, request.transfer.completed)
  }
}

/**
 * The workspace with this id, as the directory lists it. Its search matches titles and owners as
 * well as ids, in id order, so the pages are followed until the id is found or passed. It is
 * looked for among `owner`'s first, where the owner it was last listed under is known: the
 * directory reads only that owner's workspaces for those, and every workspace of the deployment
 * for a search with no owner, which is then made only for one that owner no longer has.
 */
export const findWorkspace = async (list: (query: AdminWorkspaceQuery) => PromiseLike<AdminWorkspacePage>, id: string, owner?: string): Promise<AdminWorkspaceRecord | undefined> => {
  const among = async (of: string) => {
    let cursor: string | undefined
    do {
      const page = await list(workspaceQuery({ owner: of, query: id }, cursor))
      const found = page.workspaces.find((workspace) => workspace.id === id)
      if (found || page.workspaces.some((workspace) => workspace.id > id)) return found
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return undefined
  }
  return (owner ? await among(owner) : undefined) ?? await among('')
}

/**
 * The guards for those of `chosen` that the transfers `latest` knows of took from the owner the
 * dialog shows, which the directory may not list yet: by id, as `TransferOutcomes.moved` keeps
 * them. They are read from the latest back. A completed one leaves the workspace its new
 * owner's. A held one says nothing of whether it has been opened, so the workspace is then either
 * side's. One whose answer never came may or may not have been carried out: it settles the matter
 * only where it would have given the workspace to the owner shown, who then may have it; where
 * it was to someone else, what came before it still says whether they had left.
 */
export const completedElsewhere = (chosen: readonly AdminWorkspaceRecord[], latest: readonly AdminContentRequest[]): TransferOutcomes['moved'] =>
  Object.fromEntries(chosen.flatMap((workspace) => {
    const shown = workspace.owner.id
    const known = latest
      .filter((request) => request.workspaceId === workspace.id && request.transfer !== undefined &&
        (request.state === 'failed' || (request.state === 'approved' && request.transfer.completed !== undefined)))
      .toSorted((a, b) => decidedAt(b) - decidedAt(a))
    for (const request of known) {
      const { newOwner, completed } = request.transfer!
      if (sameOwner(newOwner, shown)) return []
      if (request.state === 'failed') continue
      if (!completed && sameOwner(request.workspaceOwner, shown)) return []
      // Whose it is known to be at least: its new owner's, or whoever a held one is taken from.
      return [[workspace.id, { from: shown, to: completed ? newOwner : request.workspaceOwner, at: decidedAt(request) }]]
    }
    return []
  }))

/**
 * Which of the workspaces an open transfer dialog asks about can no longer be transferred, by
 * id: one a request came to wait on, or that changed hands, here (`moved`) or as the directory
 * now has it (`rowOf`: its row, null where it has none, undefined while that is not known).
 */
export const ineligibleOf = (
  asking: readonly AdminWorkspaceRecord[],
  requests: readonly AdminContentRequest[],
  moved: TransferOutcomes['moved'],
  rowOf: (workspace: AdminWorkspaceRecord) => AdminWorkspaceRecord | null | undefined,
): ReadonlySet<string> => new Set(asking.filter((workspace) => {
  const row = rowOf(workspace)
  return requestsOf(workspace, requests).waiting !== undefined || movedTo(moved, workspace) !== undefined ||
    (row !== undefined && row?.owner.id !== workspace.owner.id)
}).map((workspace) => workspace.id))
