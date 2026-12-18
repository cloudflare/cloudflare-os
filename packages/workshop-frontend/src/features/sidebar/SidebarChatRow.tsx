import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import type { SidebarChat } from './sidebarModel'
import SidebarRow from './SidebarRow'
import StatusMark from './StatusMark'
import SidebarAvatar from './SidebarAvatar'
import RenameField from './RenameField'
import ChatMenu from './ChatMenu'
import { compactAge } from './compactAge'
import { useWorkspaceActions } from './WorkspaceActionsProvider'

/**
 * A chat row inside a project, or a background agent's run. A chat opens as the workspace's
 * `chat`; a run as its `agent`, which the workspace page shows over whatever chat it had.
 */
const SidebarChatRow = ({ chat, kind, depth, selected, now }: {
  chat: SidebarChat
  kind: 'chat' | 'run'
  depth: number
  selected: boolean
  now: number
}) => {
  const actions = useWorkspaceActions()
  const [renaming, setRenaming] = useState(false)
  const title = chat.title || (kind === 'run' ? `Run ${chat.chatId}` : 'Untitled chat')
  return (
    <SidebarRow
      depth={depth}
      selected={selected}
      badge={chat.otherAuthor && <SidebarAvatar person={chat.otherAuthor} role="author" />}
      title={renaming
        ? <RenameField initialTitle={chat.title} label="Chat title" onCommit={(t) => actions.onRenameChat(chat, t)} onDone={() => setRenaming(false)} />
        : title}
      trailing={compactAge(chat.lastActivity, now)}
      status={chat.status && <StatusMark status={chat.status} />}
      actions={kind === 'chat' && !renaming && <ChatMenu chat={chat} onStartRename={() => setRenaming(true)} />}
      renderMain={(props) => renaming
        ? <div {...props} />
        : (
          <Link
            {...props}
            to="/workspace/$id"
            params={{ id: chat.workspaceId }}
            search={kind === 'run' ? { agent: chat.chatId } : { chat: chat.chatId }}
            aria-current={selected ? 'page' : undefined}
          />
        )}
    />
  )
}

export default SidebarChatRow
