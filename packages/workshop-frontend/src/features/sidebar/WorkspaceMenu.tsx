import { useRef } from 'react'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { DotsThree, ListChecks, PencilSimple, PushPin, PushPinSlash, ShareNetwork, SignOut, Trash } from '@phosphor-icons/react'
import { DropdownMenu } from '@cloudflare/kumo'
import type { WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { WorkspaceNotificationsMenu } from '../notifications/WorkspaceNotificationsMenu'
import { ReportFeedbackItem } from '../feedback-reports/ReportFeedbackItem'
import { reportWorkspaceAccess } from '../feedback-reports/reportWorkspaceAccess'
import { useWorkspaceActions } from './WorkspaceActionsProvider'
import { useSidebarData } from './SidebarDataProvider'
import RowActionButton from './RowActionButton'

const formatCost = (cost: number) => cost === 0 ? '$0' : cost < 0.01 ? '<$0.01' : `$${cost.toFixed(2)}`

/**
 * The one menu of a workspace, on its project row or a loose chat's row (the `⋯`): who shared it
 * and what it cost, rename, pin (which makes a chat a project), share, its pending actions (in
 * the pane's action log, opening the workspace if need be), notifications, a feedback report,
 * and delete (or leave, for a workspace shared with the user).
 */
const WorkspaceMenu = ({ workspace, kind, title, onStartRename }: {
  workspace: WorkspaceMetadataWithTimestamps
  /** What the row shows the workspace as. */
  kind: 'project' | 'chat'
  /** As the row shows it, for the confirmation. */
  title: string
  onStartRename: () => void
}) => {
  const actions = useWorkspaceActions()
  const { openPendingActions } = useSidebarData()
  const navigate = useNavigate()
  const router = useRouter()
  const trigger = useRef<HTMLButtonElement>(null)
  const shared = workspace.owner !== undefined
  // Counted live only for the workspace on screen; the account's feeds don't count a chat's.
  const pending = openPendingActions?.workspaceId === workspace.id ? openPendingActions.count : undefined
  const facts = [
    shared ? `Shared by ${workspace.owner!.name}` : undefined,
    workspace.totalCost !== undefined ? `Cost ${formatCost(workspace.totalCost)}` : undefined,
  ].filter(fact => fact !== undefined)

  // Kept to what is open already when it is this workspace, so the chat on screen stays.
  const showActions = () => {
    const here = router.state.location.pathname === `/workspace/${encodeURIComponent(workspace.id)}`
    void navigate({
      to: '/workspace/$id',
      params: { id: workspace.id },
      search: (prev: Record<string, unknown>) => ({ ...here ? prev : {}, showActions: true as const }),
    })
  }

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<RowActionButton ref={trigger} label={`Actions for ${title}`}><DotsThree size={14} weight="bold" /></RowActionButton>} />
      <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
        {facts.length > 0 && (
          <>
            <div className="px-2.5 py-1.5 text-[12px] text-kumo-subtle">{facts.join(' · ')}</div>
            <DropdownMenu.Separator />
          </>
        )}
        <DropdownMenu.Item className={MENU_ITEM} onClick={onStartRename}>
          <PencilSimple size={14} /> Rename
        </DropdownMenu.Item>
        <DropdownMenu.Item className={MENU_ITEM} onClick={() => actions.onTogglePin(workspace)}>
          {workspace.pinned ? <PushPinSlash size={14} /> : <PushPin size={14} />}
          {workspace.pinned ? 'Unpin' : kind === 'project' ? 'Pin' : 'Pin as a project'}
        </DropdownMenu.Item>
        {/* A use collaborator can neither share nor act on the workspace's actions; the server
            decides, the role only hides the items. */}
        {workspace.role !== 'use' && (
          <>
            <DropdownMenu.Item className={MENU_ITEM} onClick={() => { void actions.onShare(workspace, kind === 'chat' ? { title } : undefined) }}>
              <ShareNetwork size={14} /> Share…
            </DropdownMenu.Item>
            <DropdownMenu.Item className={MENU_ITEM} onClick={showActions}>
              <ListChecks size={14} />
              <span className="min-w-0 flex-1">Pending actions</span>
              {pending !== undefined && pending > 0 && (
                <span className="ml-3 shrink-0 text-[12px] tabular-nums text-kumo-subtle">{pending}</span>
              )}
            </DropdownMenu.Item>
          </>
        )}
        <WorkspaceNotificationsMenu
          workspaceId={workspace.id}
          mute={workspace.notificationMute}
          // The workspace list is live and carries the new mute.
          onMuteChange={() => {}}
        />
        <ReportFeedbackItem
          context={{ workspace: { id: workspace.id, access: reportWorkspaceAccess(workspace), title: workspace.title } }}
          opener={trigger}
        />
        <DropdownMenu.Separator />
        <DropdownMenu.Item variant="danger" className={MENU_ITEM_DANGER} onClick={() => actions.onDelete(workspace, title, kind)}>
          {shared ? <SignOut size={14} /> : <Trash size={14} />}
          {shared ? 'Leave…' : kind === 'project' ? 'Delete project…' : 'Delete…'}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

export default WorkspaceMenu
