import { useEffect, useId, useRef, useState } from 'react'
import { Badge, Button, Input, Loader, Table, useKumoToastManager } from '@cloudflare/kumo'
import { ArrowsLeftRight } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import {
  ADMIN_ACCESS_ERROR_CODES,
  ADMIN_GRANT_ERROR_CODES,
  getAdminAccessErrorCode,
  getAdminGrantErrorCode,
  type AdminApi,
  type AdminContentRequest,
  type AdminWorkspaceQuery,
  type AdminWorkspaceRecord,
} from '@gadgets/workshop-shared/api'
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
type RequestsUnderWay = { waiting?: AdminContentRequest; held?: AdminContentRequest }

const requestsOf = (workspace: AdminWorkspaceRecord, requests: AdminContentRequest[]): RequestsUnderWay => {
  const latestFirst = requests
    .filter((made) => made.workspaceId === workspace.id)
    .toSorted((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime())
  const waiting = latestFirst.find((made) => made.state === 'pending' ||
    (made.state === 'approved' && made.grantId === undefined && made.transfer?.completed === undefined))
  // The latest approval the workspace answered is the one it acted on.
  const answered = latestFirst.find((made) => made.state === 'approved' && made.transfer?.completed !== undefined)
  const held = answered?.transfer?.completed === false && answered.workspaceOwner === workspace.owner.id
    ? answered : undefined
  return { ...(waiting && { waiting }), ...(held && { held }) }
}

// What came of the transfers the server took, as one toast. A transfer that came back failed is
// said apart, with the server's reason (see requestTransfers()): it is not counted here.
const outcomeToast = (made: AdminContentRequest[], newOwner: string) => {
  const count = (matches: (request: AdminContentRequest) => boolean) => made.filter(matches).length
  const owned = count((request) => request.transfer?.completed === true)
  const held = count((request) => request.transfer?.completed === false)
  const waiting = count((request) => request.state === 'pending')
  const one = made.length === 1
  const what = one ? made[0].workspaceTitle || 'Untitled' : `${made.length} workspaces`
  return {
    title: owned === made.length ? `Transferred ${what}`
      : waiting === made.length ? `Requested the transfer of ${what}`
      : held === made.length ? `Approved the transfer of ${what}`
      : `Asked to transfer ${what}`,
    description: one
      ? transferOutcome(made[0]) ?? 'A super admin can approve it here or in the Audit tab.'
      : [
        [owned, `owned by ${newOwner} now`],
        [held, 'theirs once they open it and confirm their accounts'],
        [waiting, 'waiting for a super admin'],
      ].filter(([n]) => n !== 0).map(([n, text]) => `${n} ${text}`).join(', ') + '.',
    variant: 'success' as const,
  }
}

/**
 * The admin page's Workspaces tab: the deployment's workspaces, found by owner or by id and title,
 * the way to give some of them a new owner, and the transfers that wait for a super admin.
 * Listing workspaces shows their titles and owners, as the deployment's directory holds them, and
 * nothing of their content.
 */
export const AdminWorkspacesPanel = ({ admin, userId, superAdmin }: {
  admin: RpcStub<AdminApi>
  /** The signed-in admin, by canonical user id, once confirmed. */
  userId: string | undefined
  /** Whether the signed-in admin is a super admin; undefined from a backend that does not say. */
  superAdmin: boolean | undefined
}) => {
  const toasts = useKumoToastManager()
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
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set())
  // The workspaces the open dialog asks about: those selected, or the one whose row asked.
  const [asking, setAsking] = useState<AdminWorkspaceRecord[] | null>(null)
  const [hint, setHint] = useState(false)
  const pendingHeadingId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const pendingHeading = useRef<HTMLHeadingElement>(null)
  // Set by a decision, whose card goes with the focus it held once the requests are listed again.
  const refocus = useRef(false)
  // The listing in force, which a page asked for under an earlier one must not be added to.
  const listing = useRef(0)

  useEffect(() => {
    let stale = false
    const current = ++listing.current
    setFailed(false)
    admin.listWorkspaces(queryFor(filter)).then(
      (page) => {
        if (stale) return
        setWorkspaces(page.workspaces)
        setNextCursor(page.nextCursor)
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
      (listed) => {
        if (stale) return
        setRequests(listed)
        setRequestsFailed(false)
      },
      (err: unknown) => {
        if (stale) return
        logRpcFailure('Failed to list the requests waiting on workspaces:', err)
        setRequests([])
        setRequestsFailed(true)
      },
    )
    return () => {
      stale = true
      // Unless a newer listing began meanwhile, none is in force until the next begins.
      if (listing.current === current) listing.current++
    }
  }, [admin, filter, loads])

  // A decision's card goes once the requests are listed again, and the focus its button held with
  // it: the next card's place takes it, or the tab's heading when no transfer waits any more.
  useEffect(() => {
    if (!refocus.current) return
    refocus.current = false
    if (document.activeElement === null || document.activeElement === document.body) {
      (pendingHeading.current ?? heading.current)?.focus()
    }
  }, [requests])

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
      setNextCursor(page.nextCursor)
    } catch (err) {
      if (listing.current !== current) return
      logRpcFailure('Failed to list more of the deployment’s workspaces:', err)
      toasts.add({ title: 'Couldn’t load more workspaces', description: rpcFailureDescription(err), variant: 'error' })
    } finally {
      setLoadingMore(false)
    }
  }

  const shown = workspaces ?? []
  // A workspace with a request waiting can't be put in a transfer; one held for a new owner can.
  const selectable = shown.filter((workspace) => requestsOf(workspace, requests).waiting === undefined)
  const selected = selectable.filter((workspace) => selectedIds.has(workspace.id))
  const pending = requests.filter((request) => request.transfer !== undefined && request.state === 'pending')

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

  // Asks for each workspace's transfer, one request apiece, and says what came of them. Resolves
  // with what is wrong with the new owner when that stopped the first, and so every one of them.
  const requestTransfers = async (
    chosen: AdminWorkspaceRecord[], { newOwner, keepPreviousOwner, reason }: TransferRequest,
  ): Promise<string | undefined> => {
    const made: AdminContentRequest[] = []
    for (const workspace of chosen) {
      try {
        // Naming the owner the dialog showed: one that changed hands meanwhile is refused.
        made.push(await admin.requestOwnershipTransfer(
          workspace.id, newOwner, keepPreviousOwner, reason, workspace.owner.id))
      } catch (err) {
        const code = getAdminGrantErrorCode(err) ?? getAdminAccessErrorCode(err)
        if (code === ADMIN_GRANT_ERROR_CODES.newOwnerNotFound && made.length === 0 && err instanceof Error) {
          return err.message
        }
        if (code === undefined) logRpcFailure('Failed to request an ownership transfer:', err)
        toasts.add({
          title: `Couldn’t transfer ${workspace.title || 'Untitled'}`,
          description: rpcFailureDescription(err),
          variant: 'error',
        })
        // Only a refusal that is about this workspace leaves the rest worth asking for.
        if (code !== ADMIN_GRANT_ERROR_CODES.requestPending && code !== ADMIN_GRANT_ERROR_CODES.alreadyOwner &&
            code !== ADMIN_GRANT_ERROR_CODES.workspaceChanged &&
            code !== ADMIN_GRANT_ERROR_CODES.workspaceUnlisted && code !== ADMIN_ACCESS_ERROR_CODES.workspaceNotFound) {
          break
        }
      }
    }
    setAsking(null)
    // Failed covers a workspace's refusal and an answer that never came, after which it may have
    // changed hands all the same: each is said with the server's own account of it.
    const taken = made.filter((request) => request.state !== 'failed')
    for (const request of made) {
      if (request.state !== 'failed') continue
      toasts.add({
        title: `Transfer not confirmed: ${request.workspaceTitle || 'Untitled'}`,
        description: request.error,
        variant: 'error',
      })
    }
    if (taken.length > 0) toasts.add(outcomeToast(taken, newOwner))
    reload()
    return undefined
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold text-kumo-strong">Workspaces</h2>
        <p className="text-sm text-kumo-subtle mt-0.5">
          Every workspace on the deployment, by owner. Listing them shows their titles and owners,
          never their content. Transferring one gives it a new owner, once a super admin asks for
          it or approves it.
        </p>
      </div>

      {requestsFailed && (
        <section className={CARD}>
          <p role="alert" className="text-sm text-kumo-danger">
            Couldn’t load which transfers are waiting, so none can be approved or denied here and no
            workspace is marked.
          </p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={reload}>Retry</Button>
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
                  superAdmin={superAdmin}
                  onDecided={() => {
                    refocus.current = true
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
          <Button type="submit" variant="secondary">Search</Button>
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
              disabled={workspaces === null}
              onClick={() => {
                if (selected.length === 0) setHint(true)
                else setAsking(selected)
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
                        ? 'No workspace matches these filters.'
                        : 'The deployment lists no workspaces yet.'}
                    </Table.Cell>
                  </Table.Row>
                )}
                {shown.map((workspace) => {
                  const { waiting: waitingRequest, held } = requestsOf(workspace, requests)
                  const waiting = waitingRequest !== undefined
                  const title = workspace.title || 'Untitled'
                  return (
                    <Table.Row key={workspace.id}>
                      <Table.CheckCell
                        checked={selectedIds.has(workspace.id) && !waiting}
                        disabled={waiting}
                        onCheckedChange={() => toggle(workspace.id)}
                        label={`Select ${title}`}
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
                            <Badge variant="orange">Waiting for {held.transfer?.newOwner} to open it</Badge>
                          )}
                        </span>
                        <span className="block font-mono text-xs text-kumo-subtle break-all">{workspace.id}</span>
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
                        {!waiting && (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={`Transfer ${title}`}
                            onClick={() => setAsking([workspace])}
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
          superAdmin={superAdmin}
          onCancel={() => setAsking(null)}
          onRequest={(request) => requestTransfers(asking, request)}
        />
      )}
    </div>
  )
}
