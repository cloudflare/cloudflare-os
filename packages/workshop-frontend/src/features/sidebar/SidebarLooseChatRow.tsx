import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import type { SidebarChat, SidebarLooseChat } from './sidebarModel'
import SidebarRow from './SidebarRow'
import SidebarAvatar from './SidebarAvatar'
import StatusMark from './StatusMark'
import RenameField from './RenameField'
import WorkspaceMenu from './WorkspaceMenu'
import { compactAge } from './compactAge'
import { useWorkspaceActions } from './WorkspaceActionsProvider'

/**
 * A chat outside any project: the one chat of a workspace that is not a project. The row stands
 * for the workspace, so its menu pins, shares and deletes the workspace; Rename renames the chat
 * it shows (or the workspace, when the feed lists no chat in it).
 */
const SidebarLooseChatRow = ({ item, selected, now }: { item: SidebarLooseChat; selected: boolean; now: number }) => {
  const actions = useWorkspaceActions()
  // What Rename renames is fixed when it starts, though the feed may drop the chat meanwhile.
  const [renaming, setRenaming] = useState<{ chat: SidebarChat | undefined } | null>(null)
  const { workspace, chat } = item
  const title = item.title || 'Untitled chat'
  return (
    <SidebarRow
      depth={0}
      selected={selected}
      title={renaming
        ? (
          <RenameField
            initialTitle={renaming.chat ? renaming.chat.title : workspace.title}
            label="Chat title"
            onCommit={(t) => renaming.chat ? actions.onRenameChat(renaming.chat, t) : actions.onRenameWorkspace(workspace, t)}
            onDone={() => setRenaming(null)}
          />
        )
        : title}
      badge={chat?.otherAuthor && <SidebarAvatar person={chat.otherAuthor} role="author" />}
      trailing={compactAge(item.lastActivity, now)}
      status={chat?.status && <StatusMark status={chat.status} />}
      actions={!renaming && <WorkspaceMenu workspace={workspace} kind="chat" title={title} onStartRename={() => setRenaming({ chat })} />}
      renderMain={(props) => renaming
        ? <div {...props} />
        : (
          <Link
            {...props}
            to="/workspace/$id"
            params={{ id: workspace.id }}
            search={chat ? { chat: chat.chatId } : {}}
            aria-current={selected ? 'page' : undefined}
          />
        )}
    />
  )
}

export default SidebarLooseChatRow
