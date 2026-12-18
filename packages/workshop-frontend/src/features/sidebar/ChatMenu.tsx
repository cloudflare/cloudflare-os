import { DotsThree, PencilSimple, Trash } from '@phosphor-icons/react'
import { DropdownMenu } from '@cloudflare/kumo'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { useWorkspaceActions } from './WorkspaceActionsProvider'
import RowActionButton from './RowActionButton'
import type { SidebarChat } from './sidebarModel'

/** The `⋯` menu of a chat row inside a project: rename and delete. */
const ChatMenu = ({ chat, onStartRename }: { chat: SidebarChat; onStartRename: () => void }) => {
  const actions = useWorkspaceActions()
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<RowActionButton label={`Actions for ${chat.title || 'Untitled chat'}`}><DotsThree size={14} weight="bold" /></RowActionButton>} />
      <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
        <DropdownMenu.Item className={MENU_ITEM} onClick={onStartRename}>
          <PencilSimple size={14} /> Rename
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item variant="danger" className={MENU_ITEM_DANGER} onClick={() => actions.onDeleteChat(chat)}>
          <Trash size={14} /> Delete…
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

export default ChatMenu
