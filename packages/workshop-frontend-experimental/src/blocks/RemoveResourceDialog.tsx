import { useCallback, useEffect, useRef, useState } from 'react'
import { Cancel01Icon, Delete02Icon, MessageCircleIcon } from '@/components/icons'
import { Banner, Button, Dialog } from '@gadgets/ui'
import { DeleteChatPanel, type ChatDeletionLosses } from './DeleteChatDialog'
import { usePending, type ActionResult } from './usePending'

/** A chat that read data from the resource being removed. */
export type AffectedChat = {
  id: number
  title: string
}

export type RemoveResourceDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The resource's title, as it is shown in the list. */
  title: string
  /** Loads chats that read data from this resource when the dialog opens. */
  loadChats: () => Promise<readonly AffectedChat[]>
  /** Removes the resource. A rejection leaves the dialog open, under why, and checks the chats again. */
  onConfirm: () => ActionResult
  /** Reads what deleting one of the chats in the way would take with it (see DeleteChatDialog). */
  loadChatLosses: (chat: AffectedChat) => Promise<ChatDeletionLosses>
  /** Deletes one of the chats in the way, once its own confirmation is agreed. A rejection stays in that, under why. */
  onDeleteChat: (chat: AffectedChat) => ActionResult
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// Mounted only while open, so chat loading and errors start fresh each time.
const RemoveResourceContent = ({ title, loadChats, onConfirm, loadChatLosses, onDeleteChat, pending, run }: Omit<RemoveResourceDialogProps, 'open' | 'onOpenChange'> & {
  pending: boolean
  run: (action: () => ActionResult) => void
}) => {
  const [chats, setChats] = useState<readonly AffectedChat[]>()
  const [unknown, setUnknown] = useState<string>()
  const [problem, setProblem] = useState<string>()
  // The chat in the way whose deletion is being asked about, in place of the list.
  const [asking, setAsking] = useState<AffectedChat>()
  // The row to come back to from it, which is gone if the chat was deleted.
  const returnToRef = useRef<number>(undefined)
  const loadSeqRef = useRef(0)
  const footerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  // Quietly, the chats still listed stay until the answer replaces them.
  const refreshChats = (quietly = false) => {
    const seq = ++loadSeqRef.current
    if (!quietly) setChats(undefined)
    setUnknown(undefined)
    loadChats().then(
      (found) => { if (seq === loadSeqRef.current) setChats(found) },
      (error: unknown) => { if (seq === loadSeqRef.current) setUnknown(messageOf(error)) },
    )
  }

  useEffect(() => {
    refreshChats()
    return () => { loadSeqRef.current++ }
  }, [loadChats])

  const confirm = () => {
    setProblem(undefined)
    run(async () => {
      try {
        await onConfirm()
      } catch (error) {
        // A chat may have read from it since the check.
        setProblem(messageOf(error))
        refreshChats()
      }
    })
  }

  // Stable for the chat: its confirmation reads again whenever this changes.
  const loadAskingLosses = useCallback(() => loadChatLosses(asking!), [loadChatLosses, asking])
  const deleteChat = async (chat: AffectedChat) => {
    await onDeleteChat(chat)
    setAsking(undefined)
    // Gone from the list at once; the check again says whether anything else still reads from it.
    setChats((listed) => listed?.filter(({ id }) => id !== chat.id))
    refreshChats(true)
  }

  // Chats keep what they read, so the resource stays until the user has deleted each of them.
  const blocked = chats !== undefined && chats.length > 0
  const one = chats?.length === 1

  // The footer's buttons change with what the check found, which can take the focused one away
  // (Remove, refused; Try again, pressed): give focus back to the first that is left.
  useEffect(() => {
    if (document.activeElement && document.activeElement !== document.body) return
    footerRef.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus()
  }, [chats, unknown])

  // Going to a chat's confirmation, focus goes to it; coming back, to the chat's row, or the first
  // left once it was deleted, or the footer once none is.
  useEffect(() => {
    if (asking) {
      panelRef.current?.querySelector<HTMLButtonElement>('footer button:enabled')?.focus()
      return
    }
    const chatId = returnToRef.current
    if (chatId === undefined) return
    returnToRef.current = undefined
    const list = listRef.current
    const row = list?.querySelector<HTMLButtonElement>(`[data-chat-id="${chatId}"]`) ?? list?.querySelector<HTMLButtonElement>('button')
    ;(row ?? footerRef.current?.querySelector<HTMLButtonElement>('button:enabled'))?.focus()
  }, [asking])

  if (asking) {
    return (
      <div ref={panelRef} className="contents">
        <DeleteChatPanel
          title={asking.title}
          loadLosses={loadAskingLosses}
          onConfirm={() => deleteChat(asking)}
          onCancel={() => setAsking(undefined)}
          pending={pending}
          run={run}
        />
      </div>
    )
  }

  return (
    <>
      <header className="flex items-start gap-3 p-6 pb-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
          <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">
            {blocked ? `Can’t remove ${title} yet` : `Remove ${title}?`}
          </Dialog.Title>
          <Dialog.Description className="text-sm text-pretty text-kumo-subtle">
            {/* Dialog.Description passes on only its class and children, so the live region is inside. */}
            <span aria-live="polite">
              {unknown
                ? `Couldn’t check which chats use this resource: ${unknown}`
                : !chats
                  ? 'Checking which chats use this resource…'
                  : blocked
                    ? `${one ? 'This chat contains' : `These ${chats.length} chats contain`} data from it. Delete ${one ? 'it' : 'them'} first, then remove the resource.`
                    : 'People you add won’t need to verify access to this resource. Gadgets and agents won’t be able to read data from it.'}
            </span>
          </Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>
      {blocked && (
        <section aria-label="Chats to delete first" className="appears flex min-h-0 flex-col overflow-y-auto px-6 pt-2 pb-1">
          <ul ref={listRef} className="flex flex-col rounded-(--surface-radius) bg-kumo-tint p-1">
            {chats.map((chat) => (
              <li key={chat.id}>
                <button
                  type="button"
                  data-chat-id={chat.id}
                  onClick={() => {
                    returnToRef.current = chat.id
                    setAsking(chat)
                  }}
                  aria-label={`Delete ${chat.title || 'Untitled chat'}`}
                  className="flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[calc(var(--surface-radius)-0.25rem)] px-3 py-2 text-start text-sm text-kumo-default hover:bg-kumo-contrast/5 focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none"
                >
                  <MessageCircleIcon aria-hidden="true" className="size-4 shrink-0 text-kumo-subtle" />
                  <span className="min-w-0 flex-1 truncate">{chat.title || 'Untitled chat'}</span>
                  <span aria-hidden="true" className="flex shrink-0 items-center gap-1 text-kumo-danger">
                    <Delete02Icon className="size-3.5" />
                    Delete
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <footer className="flex flex-col gap-3 p-6 pt-4">
        {/* Said only once the check again has found no chat in the way, which would say why better. */}
        {problem && (unknown || chats?.length === 0) && <Banner title={`Couldn’t remove ${title}`} description={problem} />}
        <div ref={footerRef} className="flex justify-end gap-2">
          {blocked ? (
            <>
              <Dialog.Close render={(props) => <Button {...props}>Cancel</Button>} />
              {/* The check again after a deletion failed: what is listed may be out of date. */}
              {unknown && <Button variant="primary" onClick={() => refreshChats(true)}>Try again</Button>}
            </>
          ) : unknown ? (
            <>
              <Dialog.Close render={(props) => <Button {...props}>Cancel</Button>} />
              <Button variant="primary" onClick={() => refreshChats()}>Try again</Button>
            </>
          ) : (
            <>
              <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />
              {/* Not until the server has said that no chat read from this resource. */}
              <Button variant="danger" disabled={pending || !chats} onClick={confirm}>
                {pending ? 'Removing…' : 'Remove'}
              </Button>
            </>
          )}
        </div>
      </footer>
    </>
  )
}

/**
 * Asks before removing a protected resource's connections from a workspace, having checked that no
 * chat read data from it. Where some did, it lists them to be deleted first instead, each asked
 * about in its place (DeleteChatPanel) rather than in another dialog over it, and turns to the
 * removal once none is left: chats are never deleted along with it.
 */
export const RemoveResourceDialog = ({ open, onOpenChange, ...removal }: RemoveResourceDialogProps) => {
  const [pending, run] = usePending()
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next) }}>
      {open && <RemoveResourceContent {...removal} pending={pending} run={(action) => { if (!pending) run(action) }} />}
    </Dialog>
  )
}
