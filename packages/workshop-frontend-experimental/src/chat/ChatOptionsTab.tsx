import { useState } from 'react'
import { DeleteChatDialog } from '@/blocks/DeleteChatDialog'
import { DeveloperIds } from '@/blocks/DeveloperIds'
import { Button, SettingRow, SettingsCard, Switch } from '@gadgets/ui'
import { useDevMode } from '@/hooks/useDevMode'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '@/settings/useAttempt'
import { useChatDeletionLosses } from './chatDeletion'
import { notificationsOf } from './ChatNotifications'
import { useChatNotifications } from './useChatNotifications'
import { useChatSession } from './useChatSession'
import { useDeleteChat } from './useDeleteChat'

export type ChatOptionsTabProps = {
  workspaceId: string
  chatId: number
  /** The chat's title, as it is shown, which deleting asks about. */
  title: string
  /** The chat was deleted from here: go somewhere else. */
  onDeleted: () => void
  /** Goes to the conversation, where its changes can be kept before it is deleted. */
  onOpenChat: () => void
}

/**
 * What the viewer can do about a chat, as a tab of its settings, for whoever builds in its
 * workspace: whether it notifies them, marking it read or unread, and deleting it, which asks first.
 */
export const ChatOptionsTab = ({ workspaceId, chatId, title, onDeleted, onOpenChat }: ChatOptionsTabProps) => {
  const { chat } = useChatSession(workspaceId, chatId)
  const notifications = useChatNotifications(workspaceId, true)
  const deleteChat = useDeleteChat(workspaceId)
  const loadLosses = useChatDeletionLosses(workspaceId, chatId)
  const [deleting, setDeleting] = useState(false)
  const connection = useConnectionNotice()
  const devMode = useDevMode()
  // Why the last change was not made.
  const [problem, setProblem] = useState<string>()

  const row = notifications.rows.get(chatId)
  const requireParticipation = chat.status === 'ready' && chat.notificationsRequireParticipation
  const { enabled, override } = notificationsOf(row, requireParticipation)
  const unread = (row?.unreadMessageCount ?? 0) > 0

  const changeNotifications = (on: boolean) => {
    setProblem(undefined)
    if (connection?.blocked()) return
    notifications.setEnabled(chatId, on).catch((error: unknown) => setProblem(`Couldn’t change the chat’s notifications: ${messageOf(error)}`))
  }
  const changeRead = (read: boolean) => {
    setProblem(undefined)
    if (connection?.blocked()) return
    notifications.setRead(chatId, read).catch((error: unknown) => setProblem(`Couldn’t mark the chat ${read ? 'read' : 'unread'}: ${messageOf(error)}`))
  }
  const confirmDelete = async () => {
    // The connection notice says why; the dialog stays as it was, to try again.
    if (connection?.blocked()) return
    await deleteChat(chatId)
    setDeleting(false)
    onDeleted()
  }

  return (
    <>
      {problem && <p role="alert" className="px-4 text-base text-kumo-danger">{problem}</p>}
      <SettingsCard>
        <SettingRow
          title="Notify me about this chat"
          description={enabled
            ? 'Shows what is new in it as unread, and alerts you when it finishes or needs your approval.'
            : override === false
              ? 'Muted: nothing in it is shown as unread or alerted.'
              : 'Off until you take part in it: it asked to be joined first.'}
        >
          <Switch aria-label="Notify me about this chat" checked={enabled} onCheckedChange={changeNotifications} />
        </SettingRow>
        <SettingRow
          title={unread ? 'Mark as read' : 'Mark as unread'}
          description={unread
            ? 'It has messages you have not read.'
            : 'Marked unread, it stays so until another message arrives or you come back to the chat.'}
        >
          <Button onClick={() => changeRead(unread)}>{unread ? 'Mark as read' : 'Mark as unread'}</Button>
        </SettingRow>
      </SettingsCard>
      <SettingsCard>
        <SettingRow title="Delete chat" description="Deletes the conversation for everyone in the workspace, with any changes it hasn’t kept. Gadgets you’ve kept stay.">
          <Button variant="danger" onClick={() => setDeleting(true)}>Delete chat</Button>
        </SettingRow>
      </SettingsCard>
      <DeleteChatDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={title}
        loadLosses={loadLosses}
        onConfirm={confirmDelete}
        onOpenChat={() => {
          setDeleting(false)
          onOpenChat()
        }}
      />
      {devMode && <DeveloperIds ids={[{ title: 'Chat ID', value: String(chatId) }, { title: 'Workspace ID', value: workspaceId }]} />}
    </>
  )
}
