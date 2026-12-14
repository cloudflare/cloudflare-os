import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { Banner, Button, ListGroup, Tooltip, webUrl } from '@gadgets/ui'
import { Delete02Icon, InformationCircleIcon, LinkSquare02Icon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'

/** A chat that read data through a protected resource, named in the deletion confirmation. */
export type AffectedResourceChat = {
  id: number
  title?: string
}

/** One protected resource, as its row shows it. */
export type ProtectedResourceItem = {
  key: string
  title: string
  /** Its address, which its row goes to. */
  url?: string
  service: { name: string; logoUrl?: string; color?: string }
  /** Said in place of the service's name. */
  detail?: string
  /**
   * True when every connection behind this resource is ambient: the workspace re-provisions it
   * automatically, so it cannot be deleted.
   */
  ambient?: boolean
}

/**
 * What the list shows: a resource, or a reason some are asked about (a gadget, an agent or an
 * automation on the way to them, named by `title`, and what it is to what it hangs off, `detail`),
 * with what it puts in scope under it.
 */
export type ProtectedResourceEntry =
  | { kind: 'resource'; resource: ProtectedResourceItem }
  | { kind: 'reason'; key: string; title: string; detail: string; entries: ProtectedResourceEntry[] }

/**
 * Enables deleting non-ambient resources from the workspace, after showing and confirming any chats
 * that read data through them (which are deleted alongside the connection).
 */
export type ProtectedResourceRemoval = {
  listChats: (resource: ProtectedResourceItem) => Promise<AffectedResourceChat[]>
  remove: (resource: ProtectedResourceItem, chatIds: number[]) => Promise<void>
}

export type ProtectedResourceListProps = {
  entries: ProtectedResourceEntry[]
  removal?: ProtectedResourceRemoval
}

type DeletionConfirmation = {
  /** Identifies the specific tree row that was expanded (the same resource can appear in several branches). */
  rowKey: string
  resource: ProtectedResourceItem
  chats: AffectedResourceChat[] | 'loading' | 'failed'
  error?: string
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const ResourceRow = ({
  rowKey,
  resource,
  removal,
  confirmation,
  deleting,
  confirmId,
  onStartDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  rowKey: string
  resource: ProtectedResourceItem
  removal?: ProtectedResourceRemoval
  confirmation: DeletionConfirmation | null
  deleting: boolean
  confirmId: string
  onStartDelete: (rowKey: string, resource: ProtectedResourceItem) => void
  onCancelDelete: () => void
  onConfirmDelete: () => void
}) => {
  const { title, url, service, detail, ambient } = resource
  const href = webUrl(url)
  const expanded = confirmation?.rowKey === rowKey
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = `${confirmId}-title`
  const descriptionId = `${confirmId}-desc`

  const body = (
    <>
      <ServiceLogo name={service.name} src={service.logoUrl} color={service.color} small />
      <span className="flex min-w-0 flex-1 flex-col leading-snug">
        <span className="truncate font-medium text-kumo-default">{title}</span>
        <span className="truncate text-kumo-subtle">{detail ?? service.name}</span>
      </span>
    </>
  )

  // Escape collapses the inline confirmation rather than closing the dialog around it.
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !expanded || deleting) return
    event.stopPropagation()
    onCancelDelete()
  }

  return (
    <div
      onKeyDown={handleKeyDown}
      className={cn('flex flex-col rounded-2xl transition-colors', expanded && 'bg-kumo-tint/80')}
    >
      <div className="flex items-center gap-1 pe-2">
        {href ? (
          <a href={href} target="_blank" rel="noreferrer noopener" className="group flex min-w-0 flex-1 items-center gap-3 rounded-2xl p-3 text-base hover:bg-kumo-contrast/5">
            {body}
            <LinkSquare02Icon aria-label="Opens in a new tab" className="size-4 shrink-0 text-kumo-subtle opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-100" />
          </a>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl p-3 text-base">{body}</div>
        )}
        {removal && (
          ambient ? (
            <Tooltip content="Always included">
              <span
                tabIndex={0}
                aria-label={`${title} can’t be deleted: always included`}
                className="grid size-8 shrink-0 place-items-center rounded-full text-kumo-subtle outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
              >
                <InformationCircleIcon aria-hidden="true" className="size-4" />
              </span>
            </Tooltip>
          ) : (
            <Tooltip content="Delete connection">
              <Button
                variant="ghost"
                icon={<Delete02Icon />}
                aria-label={`Delete ${title} from workspace`}
                aria-expanded={expanded}
                aria-controls={expanded ? confirmId : undefined}
                disabled={deleting}
                onClick={() => (expanded ? onCancelDelete() : onStartDelete(rowKey, resource))}
                className="shrink-0 text-kumo-subtle hover:text-kumo-danger focus-visible:text-kumo-danger"
              />
            </Tooltip>
          )
        )}
      </div>

      {expanded && confirmation && (
        <div
          ref={panelRef}
          id={confirmId}
          role="group"
          tabIndex={-1}
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          className="mx-3 mb-3 flex flex-col gap-2.5 border-t border-kumo-line/80 pt-3 text-sm leading-snug text-kumo-subtle outline-none"
        >
          <p id={titleId} className="font-medium wrap-anywhere text-kumo-default">
            Delete {title}?
          </p>
          <p id={descriptionId} className="text-pretty">
            People you add will no longer need to verify access to this resource. Gadgets and agents
            will no longer be able to read data from this resource.
            {Array.isArray(confirmation.chats) && confirmation.chats.length > 0 && ' Deleting it will also delete these chats, which read data from it:'}
          </p>
          {confirmation.chats === 'loading' ? (
            <p role="status">Checking which chats read from this connection…</p>
          ) : confirmation.chats === 'failed' ? (
            <p role="status">Couldn’t check which chats read from this connection. Cancel and try again.</p>
          ) : confirmation.chats.length > 0 ? (
            <ul
              aria-labelledby={descriptionId}
              className="max-h-40 list-disc space-y-0.5 overflow-y-auto overscroll-contain ps-5 text-kumo-default"
            >
              {confirmation.chats.map((chat) => <li key={chat.id} className="wrap-anywhere">{chat.title || 'Untitled chat'}</li>)}
            </ul>
          ) : null}
          {confirmation.error && <Banner title={confirmation.error} />}
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button variant="ghost" disabled={deleting} onClick={onCancelDelete}>Cancel</Button>
            <Button
              variant="danger"
              disabled={deleting || !Array.isArray(confirmation.chats)}
              onClick={onConfirmDelete}
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

// One level of the list. What a reason puts in scope hangs off a line that starts under its name.
const Entries = ({
  entries,
  under,
  branchPath,
  removal,
  confirmation,
  deleting,
  confirmId,
  onStartDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  entries: ProtectedResourceEntry[]
  under?: string
  branchPath: string
  removal?: ProtectedResourceRemoval
  confirmation: DeletionConfirmation | null
  deleting: boolean
  confirmId: string
  onStartDelete: (rowKey: string, resource: ProtectedResourceItem) => void
  onCancelDelete: () => void
  onConfirmDelete: () => void
}) => (
  <ul aria-label={under && `In scope through ${under}`} className={cn('flex flex-col', under !== undefined && 'ms-3 border-s border-kumo-line ps-2')}>
    {entries.map((entry) => entry.kind === 'resource'
      ? (
          <li key={entry.resource.key}>
            <ResourceRow
              rowKey={`${branchPath}/${entry.resource.key}`}
              resource={entry.resource}
              removal={removal}
              confirmation={confirmation}
              deleting={deleting}
              confirmId={confirmId}
              onStartDelete={onStartDelete}
              onCancelDelete={onCancelDelete}
              onConfirmDelete={onConfirmDelete}
            />
          </li>
        )
      : (
          <li key={entry.key} className="flex flex-col">
            <p className="flex flex-col px-3 pt-3 pb-1 text-base leading-snug">
              <span className="font-medium wrap-anywhere text-kumo-default">{entry.title}</span>
              <span className="text-sm text-kumo-subtle">{entry.detail}</span>
            </p>
            <Entries
              entries={entry.entries}
              under={entry.title}
              branchPath={`${branchPath}/${entry.key}`}
              removal={removal}
              confirmation={confirmation}
              deleting={deleting}
              confirmId={confirmId}
              onStartDelete={onStartDelete}
              onCancelDelete={onCancelDelete}
              onConfirmDelete={onConfirmDelete}
            />
          </li>
        ))}
  </ul>
)

/**
 * What someone a workspace or gadget is shared with must be able to see with their own account:
 * each by its name, under its service's logo, linked where it has an address. Where the entries
 * say why a resource is asked about, it is a tree: what a gadget, an agent or an automation puts
 * in scope hangs under its name and what it is, as deep as the way to it goes, so one reached
 * more than one way is listed under each.
 */
export const ProtectedResourceList = ({ entries, removal }: ProtectedResourceListProps) => {
  const [confirmation, setConfirmation] = useState<DeletionConfirmation | null>(null)
  const [deleting, setDeleting] = useState(false)
  const loadRunRef = useRef(0)
  const confirmId = useId()

  const loadChats = async (rowKey: string, resource: ProtectedResourceItem, error?: string) => {
    if (!removal) return
    const run = ++loadRunRef.current
    setConfirmation({ rowKey, resource, chats: 'loading', error })
    try {
      const chats = await removal.listChats(resource)
      if (loadRunRef.current === run) {
        setConfirmation((current) => (current?.rowKey === rowKey ? { ...current, chats } : current))
      }
    } catch {
      if (loadRunRef.current === run) {
        setConfirmation((current) => (current?.rowKey === rowKey ? { ...current, chats: 'failed' } : current))
      }
    }
  }

  const handleCancel = () => {
    if (deleting) return
    loadRunRef.current++
    setConfirmation(null)
  }

  const handleConfirm = async () => {
    if (!removal || !confirmation || !Array.isArray(confirmation.chats) || deleting) return
    const { rowKey, resource, chats } = confirmation
    setDeleting(true)
    try {
      await removal.remove(resource, chats.map((chat) => chat.id))
      setConfirmation(null)
    } catch (error) {
      // Reload chats so the confirmation reflects what remains after a failed deletion.
      void loadChats(rowKey, resource, messageOf(error) || 'Failed to delete connection.')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <ListGroup label="Protected resources">
      <Entries
        entries={entries}
        branchPath=""
        removal={removal}
        confirmation={confirmation}
        deleting={deleting}
        confirmId={confirmId}
        onStartDelete={(rowKey, resource) => void loadChats(rowKey, resource)}
        onCancelDelete={handleCancel}
        onConfirmDelete={() => void handleConfirm()}
      />
    </ListGroup>
  )
}
