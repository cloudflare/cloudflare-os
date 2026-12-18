import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Plus } from '@phosphor-icons/react'
import { Tooltip } from '@cloudflare/kumo'
import type { ChatStatus, SidebarProject } from './sidebarModel'
import type { OpenLocation } from './useOpenLocation'
import SidebarRow from './SidebarRow'
import SidebarGadgetRow from './SidebarGadgetRow'
import SidebarChatRow from './SidebarChatRow'
import SidebarRunsRow from './SidebarRunsRow'
import SidebarAvatar from './SidebarAvatar'
import StatusMark from './StatusMark'
import DisclosureCaret from './DisclosureCaret'
import RenameField from './RenameField'
import RowActionButton from './RowActionButton'
import WorkspaceMenu from './WorkspaceMenu'
import { compactAge } from './compactAge'
import { useWorkspaceActions } from './WorkspaceActionsProvider'

const attentionStatus = ({ attention }: SidebarProject): ChatStatus | undefined =>
  attention.working ? 'working' : attention.waiting > 0 ? 'waiting' : attention.unread > 0 ? 'unread' : undefined

/**
 * A project: its row, which expands and collapses it, and when expanded its gadgets, its chats
 * and its Runs row. Collapsed, the row carries the summed status of what is inside.
 */
const SidebarProjectRow = ({ project, expanded, onToggle, open, now }: {
  project: SidebarProject
  expanded: boolean
  onToggle: () => void
  open: OpenLocation
  now: number
}) => {
  const actions = useWorkspaceActions()
  const navigate = useNavigate()
  const [renaming, setRenaming] = useState(false)
  const { workspace } = project
  const title = project.title || 'Untitled project'
  const isOpen = open.workspaceId === workspace.id
  const status = expanded ? undefined : attentionStatus(project)
  const selectedRun = isOpen ? open.agent ?? open.chat : undefined

  return (
    <>
      <SidebarRow
        depth={0}
        selected={isOpen && open.chat === undefined && open.agent === undefined && open.w === undefined}
        leading={<DisclosureCaret expanded={expanded} />}
        title={renaming
          ? <RenameField initialTitle={workspace.title} label="Project title" onCommit={(t) => actions.onRenameWorkspace(workspace, t)} onDone={() => setRenaming(false)} />
          : <span className="min-w-0 truncate font-medium">{title}</span>}
        badge={workspace.owner && <SidebarAvatar person={workspace.owner} role="owner" />}
        trailing={compactAge(project.lastActivity, now)}
        status={status && <StatusMark status={status} />}
        actions={!renaming && (
          <>
            {workspace.role !== 'use' && (
              <Tooltip
                content="New chat in this project"
                render={(
                  <RowActionButton
                    label={`New chat in ${title}`}
                    onClick={() => navigate({ to: '/', search: { project: workspace.id } })}
                  >
                    <Plus size={13} />
                  </RowActionButton>
                )}
              />
            )}
            <WorkspaceMenu workspace={workspace} kind="project" title={title} onStartRename={() => setRenaming(true)} />
          </>
        )}
        renderMain={(props) => renaming
          ? <div {...props} />
          : <button {...props} type="button" aria-expanded={expanded} onClick={onToggle} />}
      />
      {expanded && (
        <>
          {project.gadgets.map((gadget) => (
            <SidebarGadgetRow
              key={gadget.gadgetId}
              gadget={gadget}
              selected={isOpen && open.w === gadget.gadgetId && open.chat === undefined && open.agent === undefined}
            />
          ))}
          {project.chats.map((chat) => (
            <SidebarChatRow
              key={chat.chatId}
              chat={chat}
              kind="chat"
              depth={1}
              selected={isOpen && open.agent === undefined && open.chat === chat.chatId}
              now={now}
            />
          ))}
          {project.runs && (project.runs.count > 0 || project.runs.agents.length > 0) && (
            <SidebarRunsRow runs={project.runs} selectedRun={selectedRun} now={now} />
          )}
          {project.gadgets.length === 0 && project.chats.length === 0 && !project.runs?.count && !project.runs?.agents.length && (
            <p className="flex h-7 items-center pl-[30px] text-[12px] text-kumo-inactive">No chats yet</p>
          )}
        </>
      )}
    </>
  )
}

export default SidebarProjectRow
