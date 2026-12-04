import { useId, useRef, useState, type ReactNode } from 'react'
import { Button, Tooltip, useKumoToastManager } from '@cloudflare/kumo'
import { Info, Trash } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type {
  ConnectionChatRollback, ObserverBindingNeed, ObserverBindingPathStep, Overseer, WorkpieceId,
} from '@gadgets/workshop-shared/api'
import DeleteConfirmationDialog from './components/DeleteConfirmationDialog'
import { GatekeeperIcon } from './components/GatekeeperIcon'
import { WorkshopIconButton } from './components/WorkshopControls'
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

type ConnectionDeleteConfirmation = {
  requirement: ObserverBindingNeed
  chats: ConnectionChatRollback[] | 'loading' | 'failed'
  // False while the dialog closes, which keeps showing what it said.
  open: boolean
  // Set once the connection is gone: its row stays until the dialog has closed, so focus
  // returns there first and then moves on.
  deleted?: true
}

/**
 * What a recipient is asked to do before what they were given will open for them. Recipients
 * don't inherit the owner's connections: they must point their own account at each connection in
 * scope, so sharers should know that cost before they invite anyone. A gadget's connections are
 * nested under the workpieces that put them in scope; each counts once however often it appears.
 *
 * Given `deletion`, each connection can be deleted from the workspace after confirmation, except
 * an ambient one: the workspace provisions it again from the owner's account on its next open.
 */
export const ProtectedResourceList = ({
  requirements,
  failed,
  vendorBranding,
  deletion,
}: {
  requirements: ObserverBindingNeed[]
  failed: boolean
  vendorBranding: ReadonlyMap<string, VendorBranding>
  /**
   * `onDeleted` drops the row. Focus has moved to the next row's control, or the previous one's;
   * with none left it is still on the dropped row, for the dialog to place.
   */
  deletion?: {
    overseer: RpcStub<Overseer>
    onDeleted: (gatekeeperId: WorkpieceId) => void
  }
}) => {
  const toasts = useKumoToastManager()
  const [confirmation, setConfirmation] = useState<ConnectionDeleteConfirmation | null>(null)
  const [deleting, setDeleting] = useState(false)
  // The chat the confirmation is asked to delete, armed by a first click (see handleDeleteChat).
  const [chatDeletion, setChatDeletion] = useState<{ chatId: number; busy: boolean } | null>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const rowTextId = useId()
  // The ambient row whose "Always included" status is shown, pinned when tapped open.
  const [statusTooltip, setStatusTooltip] = useState<{ gatekeeperId: WorkpieceId; pinned: boolean } | null>(null)

  // Reads which chats the deletion rolls back. A refused or failed deletion reads them again:
  // they are what changed, or what is left.
  const loadChats = async (requirement: ObserverBindingNeed) => {
    if (!deletion) return
    const pending: ConnectionDeleteConfirmation = { requirement, chats: 'loading', open: true }
    // A confirmation read afresh forgets which chat an earlier one had armed for deletion.
    setConfirmation(pending)
    setChatDeletion(null)
    using gatekeeper = deletion.overseer.getGatekeeperById(requirement.gatekeeperId)
    let chats: ConnectionDeleteConfirmation['chats']
    try {
      chats = await gatekeeper.listChatsUsing()
    } catch (error) {
      console.error('Failed to check chats using connection:', error)
      chats = 'failed'
    }
    setConfirmation(current => current === pending ? { ...pending, chats } : current)
  }

  // A chat that can't be rolled back keeps its connection from being deleted, so the confirmation
  // offers to delete the chat instead. The first click arms the button; the second deletes.
  const handleDeleteChat = async (requirement: ObserverBindingNeed, chatId: number) => {
    if (!deletion || chatDeletion?.busy) return
    if (chatDeletion?.chatId !== chatId) {
      setChatDeletion({ chatId, busy: false })
      return
    }
    setChatDeletion({ chatId, busy: true })
    try {
      await deletion.overseer.deleteChat(chatId)
    } catch (err) {
      console.error('Failed to delete chat:', err)
      toasts.add({ title: (err instanceof Error && err.message) || 'Failed to delete chat.', variant: 'error' })
    }
    // Read again either way: the chat is gone from the list, or its state may have moved.
    void loadChats(requirement)
  }

  const handleDelete = async () => {
    if (!deletion || !confirmation || !Array.isArray(confirmation.chats) || deleting) return
    const { requirement, chats } = confirmation
    setDeleting(true)
    using gatekeeper = deletion.overseer.getGatekeeperById(requirement.gatekeeperId)
    try {
      await gatekeeper.remove(chats.flatMap(({ id, cutoff }) =>
        cutoff ? [{ chatId: id, sequence: cutoff.sequence }] : []))
      setConfirmation({ ...confirmation, open: false, deleted: true })
      toasts.add({ title: chats.length ? 'Connection deleted and listed chats rolled back.' : 'Connection deleted.', variant: 'success' })
    } catch (err) {
      console.error('Failed to delete connection:', err)
      toasts.add({ title: (err instanceof Error && err.message) || 'Failed to delete connection.', variant: 'error' })
      void loadChats(requirement)
    } finally {
      setDeleting(false)
    }
  }

  // The dialog has closed and returned focus to the row's control.
  const handleClosed = () => {
    setConfirmation(null)
    if (!confirmation?.deleted || !deletion) return
    const { gatekeeperId } = confirmation.requirement
    const index = requirements.findIndex(candidate => candidate.gatekeeperId === gatekeeperId)
    const neighbor = requirements[index + 1] ?? requirements[index - 1]
    if (neighbor) {
      listRef.current?.querySelector<HTMLElement>(
        `li[data-gatekeeper-id="${neighbor.gatekeeperId}"] [data-resource-control]`)?.focus()
    }
    deletion.onDeleted(gatekeeperId)
  }

  const renderControl = (requirement: ObserverBindingNeed): ReactNode => {
    const { gatekeeperId, resourceTitle } = requirement
    if (!deletion) return null
    if (requirement.creationType === 'ambient') {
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
    // Fails closed: only a kind known to be removable gets Delete.
    if (requirement.creationType !== 'gatekeeper') return null
    return (
      <Tooltip content={<span data-share-resource-tooltip>Delete connection</span>} asChild>
        <WorkshopIconButton
          danger
          className="!h-7 !w-7 shrink-0"
          data-resource-control
          onClick={() => void loadChats(requirement)}
          aria-label={`Delete ${resourceTitle} from workspace`}
        >
          <Trash size={13} />
        </WorkshopIconButton>
      </Tooltip>
    )
  }

  if (failed) {
    return (
      <p className="text-[13px] leading-5 tracking-[-0.15px] text-kumo-subtle">
        Couldn’t check which resources recipients will be asked to verify.
      </p>
    )
  }

  const renderResource = (key: string, requirement: ObserverBindingNeed): ReactNode => {
    const { gatekeeperId, vendorId, resourceTitle, resourceUrl } = requirement
    return (
      <li
        key={key}
        data-gatekeeper-id={gatekeeperId}
        className="flex min-w-0 items-center gap-3 rounded-xl px-2 py-2"
      >
        <GatekeeperIcon
          vendorId={vendorId}
          fallbackText={resourceTitle}
          {...vendorBranding.get(vendorId)}
          size={20}
          className="h-10 w-10 rounded-xl"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] leading-5 font-medium tracking-[-0.25px] text-kumo-default">
            {resourceTitle}
          </p>
          {resourceUrl && (
            <p className="truncate text-[12px] leading-4 tracking-[-0.15px] text-kumo-subtle">
              {resourceUrl}
            </p>
          )}
        </div>
        {renderControl(requirement)}
      </li>
    )
  }

  const renderConfirmation = ({ requirement, chats, open }: ConnectionDeleteConfirmation) => (
    <DeleteConfirmationDialog
      open={open}
      title={`Delete ${requirement.resourceTitle}?`}
      description="People you add will no longer need to verify access to this resource. Data left in the workspace will become visible to everyone."
      isDeleting={deleting}
      confirmDisabled={!Array.isArray(chats) || chats.some(chat => !chat.cutoff) || !!chatDeletion?.busy}
      onOpenChange={nextOpen => {
        if (!nextOpen) setConfirmation(current => current && { ...current, open: false })
      }}
      onConfirm={() => void handleDelete()}
      onClosed={handleClosed}
    >
      <div className="space-y-1 px-5 py-3 text-[12px] leading-4 text-kumo-subtle [overflow-wrap:anywhere]">
        {chats === 'loading' ? (
          <p role="status">Checking which chats read from this connection…</p>
        ) : chats === 'failed' ? (
          <p role="status">Couldn’t check which chats read from this connection. Cancel and try again.</p>
        ) : chats.length > 0 ? (
          <>
            <p id={`${rowTextId}-chats`}>
              These chats read data from it and will be rolled back to before their first read.
              Everything after that point is lost, including unrelated later work; accepted gadget
              changes stay.
            </p>
            <ul
              tabIndex={0}
              aria-labelledby={`${rowTextId}-chats`}
              className="max-h-40 list-disc space-y-0.5 overflow-y-auto overscroll-contain pl-4"
            >
              {chats.map(chat => (
                <li key={chat.id}>
                  <span className="text-kumo-default">{chat.title || 'Untitled chat'}</span>
                  {' — '}
                  {chat.cutoff
                    ? `from ${chat.cutoff.timestamp.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
                    : 'can’t be rolled back. Delete it to delete this connection.'}
                  {!chat.cutoff && (
                    <Button
                      size="xs"
                      variant="secondary-destructive"
                      className="ml-1.5"
                      disabled={deleting || chatDeletion?.busy}
                      onClick={() => { void handleDeleteChat(requirement, chat.id) }}
                    >
                      {chatDeletion?.chatId !== chat.id ? 'Delete chat'
                        : chatDeletion.busy ? 'Deleting…' : 'Confirm delete'}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p role="status">No chats read data from it.</p>
        )}
      </div>
    </DeleteConfirmationDialog>
  )

  const renderBranches = (branches: Branches, owner?: string): ReactNode => (
    <ul
      ref={owner === undefined ? listRef : undefined}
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
      {renderBranches(buildTree(requirements))}
      {confirmation && renderConfirmation(confirmation)}
    </>
  )
}
