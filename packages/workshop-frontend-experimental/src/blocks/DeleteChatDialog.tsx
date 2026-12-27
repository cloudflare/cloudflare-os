import { useEffect, useRef, useState } from 'react'
import { Cancel01Icon } from '@/components/icons'
import { Banner, Button, Dialog } from '@gadgets/ui'
import { usePending, type ActionResult } from './usePending'

/** What deleting a chat takes with it besides the conversation (see `Overseer.deleteChat()`). */
export type ChatDeletionLosses = {
  /** Gadgets the chat made that nobody has kept yet, which go entirely, by title. */
  newGadgets: string[]
  /** Gadgets already there with changes from the chat that nobody has kept yet, by title. */
  unkept: string[]
  /** The chat's working copies of repositories, by title: deleted with it, kept or not. */
  workingCopies: string[]
  /** Actions waiting for approval, which are turned down. */
  pendingActions: number
  /** The agent is at work in it, or paused on a decision, and is stopped. */
  agentWorking: boolean
}

export type DeleteChatDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The chat's title, as it is shown. */
  title: string
  /** Reads what deleting it would take with it, each time the dialog opens. */
  loadLosses: () => Promise<ChatDeletionLosses>
  /** Deletes it. A rejection leaves the dialog open, under why. */
  onConfirm: () => ActionResult
  /** Goes to the chat, where its changes can be kept before it is deleted. */
  onOpenChat?: () => void
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// "A", "A and B", "A, B and 2 more".
const names = (titles: readonly string[]) => {
  const named = titles.map((title) => title || 'Untitled')
  if (named.length <= 2) return named.join(' and ')
  return `${named.slice(0, 2).join(', ')} and ${named.length - 2} more`
}

/**
 * What deleting a chat takes with it besides the conversation, a line each, in the user's words.
 * Kept in step with workshop-frontend's `features/chat-deletion/chatDeletion.ts`, which says "accepted".
 */
export const lossLines = ({ newGadgets, unkept, workingCopies, pendingActions, agentWorking }: ChatDeletionLosses): string[] => [
  ...(newGadgets.length > 0 ? [`${newGadgets.length === 1 ? 'New gadget' : 'New gadgets'} ${names(newGadgets)}, not kept yet`] : []),
  ...(unkept.length > 0 ? [`Changes you haven’t kept to ${names(unkept)}`] : []),
  ...(pendingActions > 0 ? [`${pendingActions === 1 ? '1 action' : `${pendingActions} actions`} waiting for approval (${pendingActions === 1 ? 'it won’t' : 'they won’t'} run)`] : []),
  ...(workingCopies.length > 0 ? [`Its working ${workingCopies.length === 1 ? 'copy' : 'copies'} of ${names(workingCopies)}, including changes you’ve kept`] : []),
  ...(agentWorking ? ['The agent’s work in progress (it stops)'] : []),
]

export type DeleteChatPanelProps = Omit<DeleteChatDialogProps, 'open' | 'onOpenChange'> & {
  /** Whether the deletion, or anything else the dialog around it is doing, is still in flight. */
  pending: boolean
  /** Runs the deletion as the dialog around it runs what it does (`usePending`). */
  run: (action: () => ActionResult) => void
  /** Goes back to what the dialog around it showed before, in place of closing it. */
  onCancel?: () => void
}

/**
 * The confirmation DeleteChatDialog holds, for a dialog that asks about deleting a chat in place of
 * what it shows, rather than in another over it. Only there while it is shown: what it read, and
 * why the last try failed, start over each time.
 */
export const DeleteChatPanel = ({ title, loadLosses, onConfirm, onOpenChat, pending, run, onCancel }: DeleteChatPanelProps) => {
  const [losses, setLosses] = useState<ChatDeletionLosses>()
  const [unknown, setUnknown] = useState<string>()
  const [problem, setProblem] = useState<string>()
  const loadSeqRef = useRef(0)

  const check = () => {
    const seq = ++loadSeqRef.current
    setLosses(undefined)
    setUnknown(undefined)
    loadLosses().then(
      (found) => { if (seq === loadSeqRef.current) setLosses(found) },
      (error: unknown) => { if (seq === loadSeqRef.current) setUnknown(messageOf(error)) },
    )
  }

  useEffect(() => {
    check()
    return () => { loadSeqRef.current++ }
  }, [loadLosses])

  const confirm = () => {
    setProblem(undefined)
    run(async () => {
      try {
        await onConfirm()
      } catch (error) {
        setProblem(messageOf(error))
      }
    })
  }

  const lines = losses ? lossLines(losses) : []
  // What the chat holds that keeping it first would save.
  const keepable = losses !== undefined && (losses.newGadgets.length > 0 || losses.unkept.length > 0 || losses.pendingActions > 0)

  return (
    <>
      <header className="flex items-start gap-3 p-6 pb-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
          <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">Delete “{title || 'Untitled chat'}”?</Dialog.Title>
          <Dialog.Description className="text-sm text-pretty text-kumo-subtle">
            The conversation and its uploaded files are deleted for everyone in the workspace. Gadgets you’ve kept stay. This can’t be undone.
          </Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" disabled={pending} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>
      <section aria-label="Also deleted" aria-live="polite" className="flex min-h-0 flex-col gap-2 overflow-y-auto px-6 pt-2 pb-1 text-sm leading-normal empty:hidden">
        {unknown ? (
          <p className="text-kumo-subtle">Couldn’t check what else is in this chat: {unknown}</p>
        ) : !losses ? (
          <p className="text-kumo-subtle">Checking what else is in this chat…</p>
        ) : lines.length > 0 && (
          <div className="appears flex flex-col gap-2">
            <p className="font-medium text-kumo-default">This also deletes:</p>
            <ul className="flex list-outside list-disc flex-col gap-1 rounded-(--surface-radius) bg-kumo-tint py-2.5 ps-8 pe-4 text-kumo-default">
              {lines.map((line) => <li key={line}>{line}</li>)}
            </ul>
          </div>
        )}
      </section>
      <footer className="flex flex-col gap-3 p-6 pt-4">
        {problem && <Banner title="Couldn’t delete the chat" description={problem} />}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {keepable && onOpenChat && <Button variant="ghost" className="me-auto" disabled={pending} onClick={onOpenChat}>Open chat</Button>}
          {unknown && <Button variant="ghost" className="me-auto" disabled={pending} onClick={check}>Check again</Button>}
          {onCancel
            ? <Button disabled={pending} onClick={onCancel}>Cancel</Button>
            : <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />}
          {/* Not until what else goes is known, or couldn't be. */}
          <Button variant="danger" disabled={pending || (!losses && !unknown)} onClick={confirm}>
            {pending ? 'Deleting…' : 'Delete chat'}
          </Button>
        </div>
      </footer>
    </>
  )
}

/**
 * Asks before a chat is deleted, saying what goes with it besides the conversation, read as it
 * opens: changes nobody has kept, actions waiting for approval, its working copies and what the
 * agent is doing, with the way to the chat to keep its changes first. Whoever shows it puts it
 * away once it is done; a failure stays in it, under why.
 */
export const DeleteChatDialog = ({ open, onOpenChange, ...deletion }: DeleteChatDialogProps) => {
  const [pending, run] = usePending()
  return (
    // Not put away while it is being done.
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next) }}>
      {/* Mounted again each time it opens, so what it read starts over; drawn as it was while it closes. */}
      <DeleteChatPanel {...deletion} pending={pending} run={(action) => { if (!pending) run(action) }} />
    </Dialog>
  )
}
