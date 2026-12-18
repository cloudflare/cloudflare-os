import { DotsThree, PencilSimple, PushPin, PushPinSlash, ShareNetwork, SignOut, Trash } from '@phosphor-icons/react'
import { DropdownMenu } from '@cloudflare/kumo'
import type { WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { useWorkspaceActions } from './WorkspaceActionsProvider'
import RowActionButton from './RowActionButton'

/**
 * The `⋯` menu of a project row or a loose chat's row, which both stand for a workspace: rename,
 * pin, share, and delete (or leave, for a workspace shared with the user).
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
  const shared = workspace.owner !== undefined
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<RowActionButton label={`Actions for ${title}`}><DotsThree size={14} weight="bold" /></RowActionButton>} />
      <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
        <DropdownMenu.Item className={MENU_ITEM} onClick={onStartRename}>
          <PencilSimple size={14} /> Rename
        </DropdownMenu.Item>
        <DropdownMenu.Item className={MENU_ITEM} onClick={() => actions.onTogglePin(workspace)}>
          {workspace.pinned ? <PushPinSlash size={14} /> : <PushPin size={14} />}
          {workspace.pinned ? 'Unpin' : 'Pin'}
        </DropdownMenu.Item>
        {/* A use collaborator cannot share; the server decides, the role only hides the item. */}
        {workspace.role !== 'use' && (
          <DropdownMenu.Item className={MENU_ITEM} onClick={() => { void actions.onShare(workspace, kind === 'chat' ? { title } : undefined) }}>
            <ShareNetwork size={14} /> Share…
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Separator />
        <DropdownMenu.Item variant="danger" className={MENU_ITEM_DANGER} onClick={() => actions.onDelete(workspace, title, kind)}>
          {shared ? <SignOut size={14} /> : <Trash size={14} />}
          {shared ? 'Leave…' : 'Delete…'}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

export default WorkspaceMenu
