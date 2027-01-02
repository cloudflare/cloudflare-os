import { DeleteChatDialog } from '@/blocks/DeleteChatDialog'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useChatDeletionLosses } from './chatDeletion'
import { useDeleteChat } from './useDeleteChat'

export type DeleteChatProps = {
  workspaceId: string
  chatId: number
  /** The chat's title, as it is shown, which deleting asks about. */
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The chat was deleted, and the question put away. */
  onDeleted?: () => void
  /** Goes to the conversation, where its changes can be kept before it is deleted. */
  onOpenChat: () => void
}

/**
 * Asks whether to delete one of a workspace's chats (`DeleteChatDialog`), saying what goes with it
 * as the workspace has it now, and deletes it for everyone in the workspace. The same question
 * wherever a chat is deleted from: its settings, and its row in the workspace's list.
 */
export const DeleteChat = ({ workspaceId, chatId, title, open, onOpenChange, onDeleted, onOpenChat }: DeleteChatProps) => {
  const deleteChat = useDeleteChat(workspaceId)
  const loadLosses = useChatDeletionLosses(workspaceId, chatId)
  const connection = useConnectionNotice()
  const confirm = async () => {
    // The connection notice says why; the dialog stays as it was, to try again.
    if (connection?.blocked()) return
    await deleteChat(chatId)
    onOpenChange(false)
    onDeleted?.()
  }
  return (
    <DeleteChatDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      loadLosses={loadLosses}
      onConfirm={confirm}
      onOpenChat={() => {
        onOpenChange(false)
        onOpenChat()
      }}
    />
  )
}
