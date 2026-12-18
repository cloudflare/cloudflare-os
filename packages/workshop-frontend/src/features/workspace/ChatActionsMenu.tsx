import { useRef } from 'react'
import { DropdownMenu } from '@cloudflare/kumo'
import { DotsThree, EnvelopeOpen, EnvelopeSimple, PencilSimple, Trash } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { Overseer } from '@gadgets/workshop-shared/api'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { ChatNotificationsMenu } from '../notifications/ChatNotificationsMenu'
import { unreadCountOf, useUnreadState } from '../notifications/UnreadStateBridge'
import { ReportFeedbackItem } from '../feedback-reports/ReportFeedbackItem'
import type { ReportFeedbackContext } from '../feedback-reports/ReportFeedbackHost'
import TitleBarButton from './TitleBarButton'

/**
 * The title bar's `⋯` menu for the chat on screen: rename, mark read or unread, its notifications,
 * a feedback report about what is on screen, and delete (which asks first). The workspace's own
 * menu is its row's in the sidebar.
 */
const ChatActionsMenu = ({
  overseer, workspaceId, chatId, notificationsRequireParticipation, report, onRename, onDelete,
}: {
  overseer: RpcStub<Overseer>
  workspaceId: string
  chatId: number
  /** The chat's default when the user has set nothing (AiChatMetadata.notificationsRequireParticipation). */
  notificationsRequireParticipation: boolean
  /** Where a feedback report filed from here says the user was: the workspace, chat and gadget on screen. */
  report: ReportFeedbackContext
  onRename: () => void
  onDelete: () => void
}) => {
  const trigger = useRef<HTMLButtonElement>(null)
  const unread = useUnreadState()
  const readState = unread?.chats?.find(item => item.workspaceId === workspaceId && item.chatId === chatId)
  const unreadCount = unreadCountOf(unread, workspaceId, chatId)
  const notificationsEnabled = readState?.notificationsEnabled ?? !notificationsRequireParticipation
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={<TitleBarButton ref={trigger} label="Chat actions"><DotsThree size={16} weight="bold" /></TitleBarButton>}
      />
      <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
        <DropdownMenu.Item className={MENU_ITEM} onClick={onRename}>
          <PencilSimple size={14} /> Rename
        </DropdownMenu.Item>
        <DropdownMenu.Item
          className={MENU_ITEM}
          disabled={!unread?.chats || unreadCount === 0}
          onClick={() => { void unread?.markRead(overseer, chatId).catch(() => {}) }}
        >
          <EnvelopeOpen size={14} /> Mark read
        </DropdownMenu.Item>
        <DropdownMenu.Item
          className={MENU_ITEM}
          disabled={!unread?.chats || unreadCount > 0}
          onClick={() => { void unread?.markUnread(overseer, chatId).catch(() => {}) }}
        >
          <EnvelopeSimple size={14} /> Mark unread
        </DropdownMenu.Item>
        <ChatNotificationsMenu
          overseer={overseer}
          chatId={chatId}
          enabled={notificationsEnabled}
          override={readState?.notificationsEnabledOverride}
          disabled={!unread?.chats}
        />
        <ReportFeedbackItem context={report} opener={trigger} />
        <DropdownMenu.Separator />
        <DropdownMenu.Item variant="danger" className={MENU_ITEM_DANGER} onClick={onDelete}>
          <Trash size={14} /> Delete…
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

export default ChatActionsMenu
