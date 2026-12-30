import { useEffect, useRef, useState } from 'react'
import { Dialog } from '@cloudflare/kumo'
import { X } from '@phosphor-icons/react'
import { WorkshopButton, WorkshopIconButton } from '../../components/WorkshopControls'
import { lossLines, type ChatDeletionLosses } from './chatDeletion'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const DESCRIPTION = 'The conversation and its uploaded files are deleted for everyone in the workspace. Gadgets already accepted stay. This can’t be undone.'

// Reads what deleting the chat takes with it as it is shown, again whenever `loadLosses` changes,
// and when asked to check again.
const useLossCheck = (loadLosses: () => Promise<ChatDeletionLosses>) => {
  const [losses, setLosses] = useState<ChatDeletionLosses>()
  const [unknown, setUnknown] = useState<string>()
  const loadSeqRef = useRef(0)

  const check = () => {
    const seq = ++loadSeqRef.current
    setLosses(undefined)
    setUnknown(undefined)
    loadLosses().then(
      found => { if (seq === loadSeqRef.current) setLosses(found) },
      (error: unknown) => { if (seq === loadSeqRef.current) setUnknown(messageOf(error)) },
    )
  }

  useEffect(() => {
    check()
    return () => { loadSeqRef.current++ }
  }, [loadLosses])

  return { losses, unknown, check }
}

/**
 * DeleteChatDialog's question in a confirmation already open in a row, such as one that lists the
 * chats in the way of deleting a connection, in place of what it showed. `titleId` and
 * `descriptionId` name what the row's confirmation is labelled and described by.
 */
export const DeleteChatPanel = ({
  title,
  titleId,
  descriptionId,
  loadLosses,
  isDeleting,
  onCancel,
  onConfirm,
}: {
  title: string
  titleId: string
  descriptionId: string
  loadLosses: () => Promise<ChatDeletionLosses>
  isDeleting: boolean
  /** Goes back to what the row's confirmation showed before. */
  onCancel: () => void
  onConfirm: () => void
}) => {
  const { losses, unknown, check } = useLossCheck(loadLosses)
  const lines = losses ? lossLines(losses) : []
  return (
    <>
      <p id={titleId} className="text-[13px] leading-5 font-medium text-kumo-default">Delete “{title || 'Untitled chat'}”?</p>
      <p id={descriptionId}>{DESCRIPTION}</p>
      <section aria-label="Also deleted" aria-live="polite" className="space-y-1.5 empty:hidden">
        {unknown ? (
          <p>Couldn’t check what else is in this chat: {unknown}</p>
        ) : !losses ? (
          <p>Checking what else is in this chat…</p>
        ) : lines.length > 0 && (
          <>
            <p className="font-medium text-kumo-default">This also deletes:</p>
            <ul className="list-outside list-disc space-y-0.5 rounded-lg bg-kumo-tint py-1.5 ps-6 pe-2 text-[13px] leading-5 text-kumo-default">
              {lines.map(line => <li key={line}>{line}</li>)}
            </ul>
          </>
        )}
      </section>
      <div className="flex items-center justify-end gap-2 pt-1">
        {unknown && <WorkshopButton className="me-auto" disabled={isDeleting} onClick={check}>Check again</WorkshopButton>}
        <WorkshopButton onClick={onCancel} disabled={isDeleting}>Cancel</WorkshopButton>
        {/* Not until what else goes is known, or couldn't be. */}
        <WorkshopButton tone="danger" onClick={onConfirm} disabled={isDeleting || (!losses && !unknown)} className="min-w-[64px]">
          {isDeleting ? 'Deleting...' : 'Delete chat'}
        </WorkshopButton>
      </div>
    </>
  )
}

/**
 * Asks before a chat is deleted, saying what goes with it besides the conversation, read as it
 * opens: changes nobody has accepted, actions waiting for approval, its working copies and what the
 * agent is doing, with the way to the chat to accept its changes first. Mounted per request: what
 * it read starts over each time.
 */
export const DeleteChatDialog = ({
  title,
  loadLosses,
  isDeleting,
  onOpenChange,
  onConfirm,
  onOpenChat,
}: {
  /** The chat's title, as it is shown. */
  title: string
  /** Reads what deleting it would take with it. */
  loadLosses: () => Promise<ChatDeletionLosses>
  isDeleting: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  /** Goes to the chat, where its changes can be accepted before it is deleted. */
  onOpenChat?: () => void
}) => {
  const { losses, unknown, check } = useLossCheck(loadLosses)
  const lines = losses ? lossLines(losses) : []
  // What the chat holds that accepting it first would save.
  const acceptable = losses !== undefined && (losses.newGadgets.length > 0 || losses.unaccepted.length > 0 || losses.pendingActions > 0)

  return (
    <Dialog.Root open onOpenChange={next => { if (!isDeleting) onOpenChange(next) }}>
      <Dialog className="responsive-dialog !z-[1000] p-0 sm:w-[440px]" size="sm">
        <div className="flex items-start justify-between gap-4 border-b border-kumo-line px-5 py-4">
          <div className="min-w-0">
            <Dialog.Title className="text-[15px] leading-5 font-medium tracking-[-0.3px] [overflow-wrap:anywhere] text-kumo-default">
              Delete “{title || 'Untitled chat'}”?
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
              {DESCRIPTION}
            </Dialog.Description>
          </div>
          <Dialog.Close
            render={props => (
              <WorkshopIconButton {...props} className="!h-7 !w-7" disabled={isDeleting} aria-label="Close">
                <X size={16} />
              </WorkshopIconButton>
            )}
          />
        </div>

        <section aria-label="Also deleted" aria-live="polite" className="space-y-2 px-5 py-3 text-[13px] leading-5 empty:hidden">
          {unknown ? (
            <p className="text-kumo-subtle">Couldn’t check what else is in this chat: {unknown}</p>
          ) : !losses ? (
            <p className="text-kumo-subtle">Checking what else is in this chat…</p>
          ) : lines.length > 0 && (
            <>
              <p className="font-medium text-kumo-default">This also deletes:</p>
              <ul className="list-outside list-disc space-y-1 rounded-lg bg-kumo-tint py-2 ps-7 pe-3 text-kumo-default">
                {lines.map(line => <li key={line}>{line}</li>)}
              </ul>
            </>
          )}
        </section>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-kumo-line px-5 py-3">
          {acceptable && onOpenChat && <WorkshopButton className="!h-9 me-auto" disabled={isDeleting} onClick={onOpenChat}>Open chat</WorkshopButton>}
          {unknown && <WorkshopButton className="!h-9 me-auto" disabled={isDeleting} onClick={check}>Check again</WorkshopButton>}
          <Dialog.Close
            render={props => (
              <WorkshopButton {...props} className="!h-9" disabled={isDeleting}>
                Cancel
              </WorkshopButton>
            )}
          />
          {/* Not until what else goes is known, or couldn't be. */}
          <WorkshopButton
            tone="danger"
            onClick={onConfirm}
            disabled={isDeleting || (!losses && !unknown)}
            className="!h-9 min-w-[64px]"
          >
            {isDeleting ? 'Deleting...' : 'Delete chat'}
          </WorkshopButton>
        </div>
      </Dialog>
    </Dialog.Root>
  )
}
