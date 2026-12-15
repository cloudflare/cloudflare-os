import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Tooltip, useKumoToastManager } from '@cloudflare/kumo'
import { Info, ShieldCheck, Trash } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import {
  ADMIN_CONNECTION_ID,
  type AiChatMetadata, type ObserverBindingNeed, type ObserverBindingPathStep, type Overseer,
  type WorkpieceId,
} from '@gadgets/workshop-shared/api'
import { GatekeeperIcon } from './components/GatekeeperIcon'
import { WorkshopButton, WorkshopIconButton } from './components/WorkshopControls'
import type { VendorBranding } from './useVendorBranding'

type Branches = Map<string, Branch>
type Branch =
  | { kind: 'step'; step: ObserverBindingPathStep; children: Branches }
  | { kind: 'resource'; requirement: ObserverBindingNeed }

// Resources first, then workpieces, then hooks, then historical requirements.
const ORDER = { resource: 0, gadget: 1, agentSpawner: 1, hook: 2, historicalRequirement: 3 }

// One branch per workpiece, so a spawner or gadget on the way to several connections shows once.
// A connection with no route (a workspace grant's) or an empty one (bound directly) sits at the top.
const buildTree = (requirements: ObserverBindingNeed[]): Branches => {
  const root: Branches = new Map()
  for (const requirement of requirements) {
    const resourceKey = `resource:${requirement.gatekeeperId}`
    const leaf: Branch = { kind: 'resource', requirement }
    for (const path of requirement.paths?.length ? requirement.paths : [[]]) {
      let siblings = root
      for (const step of path) {
        const stepKey = step.type === 'historicalRequirement' ? step.type : `${step.type}:${step.id}`
        let branch = siblings.get(stepKey)
        if (branch?.kind !== 'step') {
          branch = { kind: 'step', step, children: new Map() }
          siblings.set(stepKey, branch)
        }
        siblings = branch.children
      }
      siblings.set(resourceKey, leaf)
    }
  }
  return root
}

// `owner` names the workpiece the step hangs off.
const describeStep = (step: ObserverBindingPathStep, owner: string) => {
  switch (step.type) {
    case 'agentSpawner':
      return { title: step.title, detail: `Agent spawner used by ${owner}` }
    case 'gadget':
      return { title: step.title, detail: `Gadget used by ${owner}` }
    case 'hook':
      return { title: step.title, detail: `Enabled hook on ${owner}` }
    case 'historicalRequirement':
      return {
        title: 'Historical requirements',
        detail: `Data previously read from these resources may still be stored in ${owner}`,
      }
  }
}

/** Stable identity for deduplicating connections that read the same underlying resource. */
export const protectedResourceIdentity = (need: Pick<ObserverBindingNeed, 'vendorId' | 'resourceUrl' | 'resourceTitle'>): string =>
  need.vendorId.toLowerCase() + (need.resourceUrl ? ' url:' + need.resourceUrl : ' title:' + need.resourceTitle)

const countDistinctResources = (requirements: readonly ObserverBindingNeed[]): number =>
  new Set(requirements.map(protectedResourceIdentity)).size

type ConnectionDeletion = {
  requirement: ObserverBindingNeed
  chats: Pick<AiChatMetadata, 'id' | 'title'>[] | 'loading' | 'failed'
}

/**
 * What a recipient is asked to do before what they were given will open for them. Recipients
 * don't inherit the owner's connections: they must point their own account at each connection in
 * scope, so sharers should know that cost before they invite anyone. A gadget's connections are
 * nested under the workpieces that put them in scope; each counts once however often it appears.
 *
 * Given `deletion`, each connection can be deleted from the workspace once confirmed in its row,
 * except an ambient one: the workspace provisions it again from the owner's account on its next
 * open.
 */
export const ProtectedResourceList = ({
  requirements,
  failed,
  vendorBranding,
  privateResourceKeys,
  gadget = false,
  deletion,
}: {
  requirements: ObserverBindingNeed[]
  failed: boolean
  vendorBranding: ReadonlyMap<string, VendorBranding>
  /** Resource identities statically private to the owner's account (`ownerOnly`). */
  privateResourceKeys?: ReadonlySet<string>
  /** True when showing a single gadget's resources rather than a whole workspace's. */
  gadget?: boolean
  /**
   * `onDeleted` drops the row. Focus still in the row has moved to the next row's control, or the
   * previous one's; with none left it is still in the dropped row, for the dialog to place. Focus
   * the user moved elsewhere meanwhile stays there. `onFocusLost` places focus that a collapsed
   * confirmation took with its row: the only one a failed refresh leaves.
   */
  deletion?: {
    overseer: RpcStub<Overseer>
    onDeleted: (gatekeeperId: WorkpieceId) => void
    onFocusLost: () => void
  }
}) => {
  const toasts = useKumoToastManager()
  // The row expanded to confirm its deletion, at most one at a time.
  const [confirmation, setConfirmation] = useState<ConnectionDeletion | null>(null)
  const [deleting, setDeleting] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const focusedGatekeeperIdRef = useRef<WorkpieceId | null>(null)
  const rowTextId = useId()
  // The ambient row whose "Always included" status is shown, pinned when tapped open.
  const [statusTooltip, setStatusTooltip] = useState<{ gatekeeperId: WorkpieceId; pinned: boolean } | null>(null)

  // A failed refresh replaces the rows with its notice, except an open confirmation's: a deletion
  // may be in flight there, and it must stay where focus and the outcome can reach it. The list
  // keeps its place in the tree either way, so React doesn't remount the row focus is in.
  const rows = failed ? (confirmation ? [confirmation.requirement] : []) : requirements
  const privateRows = rows.filter(requirement => privateResourceKeys?.has(protectedResourceIdentity(requirement)))
  const otherRows = rows.filter(requirement => !privateResourceKeys?.has(protectedResourceIdentity(requirement)))
  const displayed = [...privateRows, ...otherRows]
  const privateCount = countDistinctResources(privateRows)
  const otherCount = countDistinctResources(otherRows)

  const controlOf = (gatekeeperId: WorkpieceId) => listRef.current?.querySelector<HTMLElement>(
    `li[data-gatekeeper-id="${gatekeeperId}"] [data-resource-control]`)

  // Keep focus on the same row's control if vendor metadata resolves after focus entered the list
  // and moves that row into the Private section.
  useLayoutEffect(() => {
    const id = focusedGatekeeperIdRef.current
    if (id !== null && document.activeElement === document.body) {
      controlOf(id)?.focus({ preventScroll: true })
    }
  }, [privateRows.length])

  // Reads which chats the deletion takes with it. A refused or failed deletion reads them again:
  // they are what changed, or what is left. Each state is flushed so the row can be scrolled to
  // show the whole confirmation, whose size the list decides.
  const loadChats = async (requirement: ObserverBindingNeed) => {
    if (!deletion) return
    const pending: ConnectionDeletion = { requirement, chats: 'loading' }
    flushSync(() => setConfirmation(pending))
    panelRef.current?.scrollIntoView({ block: 'nearest' })
    using gatekeeper = deletion.overseer.getGatekeeperById(requirement.gatekeeperId)
    let chats: ConnectionDeletion['chats']
    try {
      chats = await gatekeeper.listChatsUsing()
    } catch (error) {
      console.error('Failed to check chats using connection:', error)
      chats = 'failed'
    }
    flushSync(() => setConfirmation(current => current === pending ? { ...pending, chats } : current))
    // Not while the user is in another row: scrolling to this one would leave theirs out of view.
    const focusedRow = document.activeElement?.closest<HTMLElement>('li[data-gatekeeper-id]')
    if (!focusedRow || focusedRow.dataset.gatekeeperId === `${requirement.gatekeeperId}`) {
      panelRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }

  const collapse = () => {
    if (!confirmation || deleting) return
    const { gatekeeperId } = confirmation.requirement
    flushSync(() => setConfirmation(null))
    const control = controlOf(gatekeeperId)
    if (control) control.focus()
    else deletion?.onFocusLost()
  }

  const handleDelete = async () => {
    if (!deletion || !confirmation || !Array.isArray(confirmation.chats) || deleting) return
    const { requirement, chats } = confirmation
    // Its buttons disable themselves, so hold focus where Escape still reaches the row.
    panelRef.current?.focus()
    setDeleting(true)
    try {
      using gatekeeper = deletion.overseer.getGatekeeperById(requirement.gatekeeperId)
      // Resolved first: a lookup that fails must leave every chat in place.
      await gatekeeper.getId()
      // The chats go first: the connection is kept while one that read through it remains.
      const failed = (await Promise.allSettled(chats.map(({ id }) => deletion.overseer.deleteChat(id))))
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed.length > 0) {
        throw new Error(failed.length === 1
          ? 'Connection kept because one chat could not be deleted.'
          : `Connection kept because ${failed.length} chats could not be deleted.`,
        { cause: failed.map(({ reason }) => reason) })
      }
      await gatekeeper.remove()
    } catch (err) {
      console.error('Failed to delete connection:', err)
      toasts.add({ title: (err instanceof Error && err.message) || 'Failed to delete connection.', variant: 'error' })
      setDeleting(false)
      void loadChats(requirement)
      return
    }
    toasts.add({ title: chats.length ? 'Connection and listed chats deleted.' : 'Connection deleted.', variant: 'success' })
    // The neighbor's control re-enables first; the row, panel included, goes only after focus
    // has left it, or stays in it for onDeleted to place.
    const focusInRow = listRef.current?.querySelector(`li[data-gatekeeper-id="${requirement.gatekeeperId}"]`)
      ?.contains(document.activeElement) ?? false
    flushSync(() => setDeleting(false))
    const index = displayed.findIndex(candidate => candidate.gatekeeperId === requirement.gatekeeperId)
    const neighbor = displayed[index + 1] ?? displayed[index - 1]
    if (focusInRow && neighbor) controlOf(neighbor.gatekeeperId)?.focus()
    setConfirmation(null)
    deletion.onDeleted(requirement.gatekeeperId)
  }

  // Escape collapses the confirmation rather than closing the dialog around it.
  const handlePanelKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    collapse()
  }

  const renderControl = (requirement: ObserverBindingNeed): ReactNode => {
    const { gatekeeperId, resourceTitle } = requirement
    if (!deletion) return null
    if (requirement.ambient) {
      const statusId = `${rowTextId}-${gatekeeperId}-status`
      const shown = statusTooltip?.gatekeeperId === gatekeeperId
      return (
        <Tooltip
          open={shown}
          onOpenChange={(nextOpen, details) => {
            // The button owns tap toggling; Kumo otherwise closes on pointerdown.
            if (details.reason === 'trigger-press') return
            setStatusTooltip(current => {
              // Hybrid devices synthesize mouseleave after a tap.
              if (details.reason === 'trigger-hover' && current?.pinned) return current
              if (nextOpen) return { gatekeeperId, pinned: false }
              return current?.gatekeeperId === gatekeeperId ? null : current
            })
          }}
          content={<span role="tooltip" id={statusId} data-share-resource-tooltip>Always included</span>}
          asChild
        >
          <button
            type="button"
            data-resource-control
            aria-label={`${resourceTitle} can’t be deleted`}
            aria-describedby={shown ? statusId : undefined}
            onClick={() => setStatusTooltip(current => current?.gatekeeperId === gatekeeperId
              ? null : { gatekeeperId, pinned: true })}
            className="grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-lg text-kumo-inactive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
          >
            <Info size={14} />
          </button>
        </Tooltip>
      )
    }
    const expanded = confirmation?.requirement.gatekeeperId === gatekeeperId
    return (
      <Tooltip content={<span data-share-resource-tooltip>Delete connection</span>} asChild>
        <WorkshopIconButton
          danger
          className="!h-7 !w-7 shrink-0"
          data-resource-control
          disabled={deleting}
          aria-expanded={expanded}
          aria-controls={expanded ? `${rowTextId}-confirm` : undefined}
          onClick={() => expanded ? collapse() : void loadChats(requirement)}
          aria-label={`Delete ${resourceTitle} from workspace`}
        >
          <Trash size={13} />
        </WorkshopIconButton>
      </Tooltip>
    )
  }

  const renderConfirmation = ({ requirement, chats }: ConnectionDeletion) => (
    <div
      ref={panelRef}
      id={`${rowTextId}-confirm`}
      role="group"
      tabIndex={-1}
      aria-labelledby={`${rowTextId}-confirm-title`}
      aria-describedby={`${rowTextId}-confirm-description`}
      className="mt-2 space-y-2 border-t border-kumo-line px-1 pt-3 pb-1 text-[12px] leading-4 text-kumo-subtle outline-none [overflow-wrap:anywhere]"
    >
      <p id={`${rowTextId}-confirm-title`} className="text-[13px] leading-5 font-medium text-kumo-default">
        Delete {requirement.resourceTitle}?
      </p>
      <p id={`${rowTextId}-confirm-description`}>
        People you add will no longer need to verify access to this resource. Gadgets and agents
        will no longer be able to read data from this resource.
        {Array.isArray(chats) && chats.length > 0 && ' Deleting it will also delete these chats, which read data from it:'}
      </p>
      {chats === 'loading' ? (
        <p role="status">Checking which chats read from this connection…</p>
      ) : chats === 'failed' ? (
        <p role="status">Couldn’t check which chats read from this connection. Cancel and try again.</p>
      ) : chats.length > 0 ? (
        <ul
          tabIndex={0}
          aria-labelledby={`${rowTextId}-confirm-description`}
          className="max-h-40 list-disc space-y-0.5 overflow-y-auto overscroll-contain pl-4"
        >
          {chats.map(chat => <li key={chat.id}>{chat.title || 'Untitled chat'}</li>)}
        </ul>
      ) : null}
      <div className="flex items-center justify-end gap-2 pt-1">
        <WorkshopButton onClick={collapse} disabled={deleting}>Cancel</WorkshopButton>
        <WorkshopButton
          tone="danger"
          onClick={() => void handleDelete()}
          disabled={deleting || !Array.isArray(chats)}
          className="min-w-[64px]"
        >
          {deleting ? 'Deleting...' : 'Delete'}
        </WorkshopButton>
      </div>
    </div>
  )

  const renderResource = (key: string, requirement: ObserverBindingNeed): ReactNode => {
    const { gatekeeperId, vendorId, resourceTitle, resourceUrl } = requirement
    // The admin connection asks no account: it admits only deployment admins.
    const admin = vendorId === ADMIN_CONNECTION_ID
    const detail = admin ? 'Only deployment admins can open what you share' : resourceUrl
    const expanded = confirmation?.requirement.gatekeeperId === gatekeeperId
    return (
      <li
        key={key}
        data-gatekeeper-id={gatekeeperId}
        onKeyDown={expanded ? handlePanelKeyDown : undefined}
        className={`min-w-0 rounded-xl px-2 py-2 ${expanded ? 'bg-kumo-elevated' : ''}`}
      >
        <div className="flex min-w-0 items-center gap-3">
          {admin
            ? (
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-kumo-tint text-kumo-default">
                  <ShieldCheck size={20} weight="duotone" />
                </div>
              )
            : (
                <GatekeeperIcon
                  vendorId={vendorId}
                  fallbackText={resourceTitle}
                  {...vendorBranding.get(vendorId)}
                  size={20}
                  className="h-10 w-10 rounded-xl"
                />
              )}
          <div className="min-w-0 flex-1">
            <p className="truncate text-[14px] leading-5 font-medium tracking-[-0.25px] text-kumo-default">
              {resourceTitle}
            </p>
            {detail && (
              <p className="truncate text-[12px] leading-4 tracking-[-0.15px] text-kumo-subtle">
                {detail}
              </p>
            )}
          </div>
          {renderControl(requirement)}
        </div>
        {confirmation && expanded && renderConfirmation(confirmation)}
      </li>
    )
  }

  const renderBranches = (branches: Branches, owner?: string): ReactNode => (
    <ul
      role="list"
      className={owner === undefined
        ? 'overflow-hidden rounded-2xl border border-kumo-line/80 bg-kumo-base p-2'
        : 'ms-1 border-s border-kumo-line ps-2 sm:ps-3'}
    >
      {Array.from(branches).toSorted(([, a], [, b]) =>
        ORDER[a.kind === 'step' ? a.step.type : a.kind] - ORDER[b.kind === 'step' ? b.step.type : b.kind],
      ).map(([key, branch]) => {
        if (branch.kind === 'resource') return renderResource(key, branch.requirement)
        const { title, detail } = describeStep(branch.step, owner ?? 'this gadget')
        return (
          <li key={key}>
            <div className="px-2 py-2 [overflow-wrap:anywhere]">
              <p className="text-[14px] leading-5 font-medium text-kumo-default">{title}</p>
              <p className="text-[12px] leading-4 text-kumo-subtle">{detail}</p>
            </div>
            {renderBranches(branch.children, title)}
          </li>
        )
      })}
    </ul>
  )

  return (
    <>
      {failed && (
        <p className="text-[13px] leading-5 tracking-[-0.15px] text-kumo-subtle">
          Couldn’t check which resources recipients will be asked to verify.
        </p>
      )}
      {(!failed || rows.length > 0) && (
        <div
          ref={listRef}
          onFocusCapture={event => {
            const row = (event.target as HTMLElement).closest<HTMLElement>('li[data-gatekeeper-id]')
            focusedGatekeeperIdRef.current = row ? Number(row.dataset.gatekeeperId) : null
          }}
          onBlurCapture={event => {
            if (event.relatedTarget instanceof Node && !listRef.current?.contains(event.relatedTarget)) {
              focusedGatekeeperIdRef.current = null
            }
          }}
          className={privateRows.length > 0 ? 'space-y-4' : undefined}
        >
          {privateRows.length > 0 && (
            <section aria-label="Private" className="space-y-1.5">
              <div className="px-1">
                <h3 className="text-[13px] leading-5 font-medium text-kumo-default">
                  Private <span className="font-normal text-kumo-subtle">({privateCount})</span>
                </h3>
                <p className="text-[12px] leading-4 text-kumo-subtle">
                  {gadget
                    ? 'These resources prevent other people from using this gadget live.'
                    : 'These resources prevent other people from opening this workspace.'}
                </p>
              </div>
              {renderBranches(buildTree(privateRows))}
            </section>
          )}
          {otherRows.length > 0 && (
            <div className={privateRows.length > 0 ? 'space-y-1.5' : undefined}>
              {privateRows.length > 0 && (
                <h3 className="px-1 text-[13px] leading-5 font-medium text-kumo-default">
                  Other protected resources <span className="font-normal text-kumo-subtle">({otherCount})</span>
                </h3>
              )}
              {renderBranches(buildTree(otherRows))}
            </div>
          )}
        </div>
      )}
    </>
  )
}
