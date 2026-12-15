import { useEffect, useRef, useState } from 'react'
import { Cancel01Icon } from '@/components/icons'
import { Banner, Button, Dialog } from '@gadgets/ui'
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
  /** Removes the resource and its listed chats. A rejection leaves the dialog open, under why. */
  onConfirm: (chatIds: readonly number[]) => ActionResult
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// Mounted only while open, so chat loading and errors start fresh each time.
const RemoveResourceContent = ({ title, loadChats, onConfirm, pending, run }: Omit<RemoveResourceDialogProps, 'open' | 'onOpenChange'> & {
  pending: boolean
  run: (action: () => ActionResult) => void
}) => {
  const [chats, setChats] = useState<readonly AffectedChat[]>()
  const [unknown, setUnknown] = useState<string>()
  const [problem, setProblem] = useState<string>()
  const loadSeqRef = useRef(0)

  const refreshChats = () => {
    const seq = ++loadSeqRef.current
    setChats(undefined)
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
    if (!chats) return
    setProblem(undefined)
    run(async () => {
      try {
        await onConfirm(chats.map((chat) => chat.id))
      } catch (error) {
        setProblem(messageOf(error))
        refreshChats()
      }
    })
  }

  const removeLabel = pending
    ? 'Removing…'
    : chats && chats.length > 0
      ? `Remove & delete ${chats.length} ${chats.length === 1 ? 'chat' : 'chats'}`
      : 'Remove'

  return (
    <>
      <header className="flex items-start gap-3 p-6 pb-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
          <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">Remove {title}?</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">
            {unknown
              ? `Couldn’t check which chats read from this resource: ${unknown}`
              : chats
                ? 'People you add won’t need to verify access to this resource. Gadgets and agents won’t be able to read data from it.'
                : 'Checking which chats read from this resource…'}
          </Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>
      {chats && chats.length > 0 && (
        <section aria-label="Chats that will be deleted" className="appears flex min-h-0 flex-col gap-2 overflow-y-auto px-6 pt-2 pb-1">
          <p className="text-sm leading-normal text-kumo-subtle">
            Removing it will also delete {chats.length === 1 ? 'this chat, which' : 'these chats, which'} read data from it:
          </p>
          <ul className="flex list-inside list-disc flex-col gap-1 rounded-(--surface-radius) bg-kumo-tint px-4 py-2.5 text-sm text-kumo-default">
            {chats.map((chat) => (
              <li key={chat.id} className="truncate">{chat.title || 'Untitled chat'}</li>
            ))}
          </ul>
        </section>
      )}
      <footer className="flex flex-col gap-3 p-6 pt-4">
        {problem && <Banner title={`Couldn’t remove ${title}`} description={problem} />}
        <div className="flex justify-end gap-2">
          <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />
          {/* Not until the server has said which chats read from this resource. */}
          <Button variant="danger" disabled={pending || !chats} onClick={confirm}>
            {removeLabel}
          </Button>
        </div>
      </footer>
    </>
  )
}

/**
 * Asks before removing a protected resource's connections from a workspace, having checked which
 * chats read data from it and will be deleted with it.
 */
export const RemoveResourceDialog = ({ open, onOpenChange, ...removal }: RemoveResourceDialogProps) => {
  const [pending, run] = usePending()
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next) }}>
      {open && <RemoveResourceContent {...removal} pending={pending} run={(action) => { if (!pending) run(action) }} />}
    </Dialog>
  )
}
