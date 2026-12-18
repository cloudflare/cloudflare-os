import { useRef } from 'react'
import { DropdownMenu } from '@cloudflare/kumo'
import { DotsThreeVertical, PencilSimple, PushPin, PushPinSlash, Trash } from '@phosphor-icons/react'
import type { NotificationMute } from '@gadgets/workshop-shared/api'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { WorkspaceNotificationsMenu } from '../notifications/WorkspaceNotificationsMenu'
import { ReportFeedbackItem } from '../feedback-reports/ReportFeedbackItem'
import type { ReportFeedbackContext } from '../feedback-reports/ReportFeedbackHost'
import TitleBarButton from './TitleBarButton'

const formatCost = (cost: number) => cost === 0 ? '$0' : cost < 0.01 ? '<$0.01' : `$${cost.toFixed(2)}`

/**
 * The title bar's overflow menu for the workspace: what the classic top bar offered that has no
 * place of its own in the title bar yet (notifications, a feedback report, delete), and pinning,
 * which is how a chat outside a project becomes one. Its owner and cost are on the details rail's
 * Project card, so callers pass them here only where that rail cannot be opened.
 */
const ProjectMenu = ({ kind, ownerName, totalCost, pinned, onTogglePin, mute, report, onRename, onDelete }: {
  /** What the sidebar shows the workspace as. */
  kind: 'project' | 'chat'
  ownerName: string | undefined
  totalCost: number | undefined
  /** Whether the user pinned it, once known. Pinning a chat outside a project makes it one. */
  pinned: boolean | undefined
  onTogglePin: () => void
  /** The user's mute of the workspace, once known. */
  mute: { workspaceId: string; value: NotificationMute | undefined; onChange: (mute: NotificationMute | undefined) => void } | undefined
  /** Where a feedback report filed from here says the user was: the workspace, chat and gadget on screen. */
  report: ReportFeedbackContext
  onRename: (() => void) | undefined
  /** Only the owner can delete a workspace. */
  onDelete: (() => void) | undefined
}) => {
  const trigger = useRef<HTMLButtonElement>(null)
  const facts = [
    ownerName !== undefined ? `Shared by ${ownerName}` : undefined,
    totalCost !== undefined ? `Cost ${formatCost(totalCost)}` : undefined,
  ].filter(fact => fact !== undefined)
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={(
          <TitleBarButton ref={trigger} label={kind === 'project' ? 'Project actions' : 'More actions'}>
            <DotsThreeVertical size={16} weight="bold" />
          </TitleBarButton>
        )}
      />
      <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
        {facts.length > 0 && (
          <>
            <div className="px-2.5 py-1.5 text-[12px] text-kumo-subtle">{facts.join(' · ')}</div>
            <DropdownMenu.Separator />
          </>
        )}
        {onRename && (
          <DropdownMenu.Item className={MENU_ITEM} onClick={onRename}>
            <PencilSimple size={14} /> Rename project
          </DropdownMenu.Item>
        )}
        {pinned !== undefined && (
          <DropdownMenu.Item className={MENU_ITEM} onClick={onTogglePin}>
            {pinned ? <PushPinSlash size={14} /> : <PushPin size={14} />}
            {pinned ? 'Unpin' : kind === 'project' ? 'Pin project' : 'Pin as a project'}
          </DropdownMenu.Item>
        )}
        {mute && (
          <WorkspaceNotificationsMenu workspaceId={mute.workspaceId} mute={mute.value} onMuteChange={mute.onChange} />
        )}
        <ReportFeedbackItem context={report} opener={trigger} />
        {onDelete && (
          <>
            <DropdownMenu.Separator />
            <DropdownMenu.Item variant="danger" className={MENU_ITEM_DANGER} onClick={onDelete}>
              <Trash size={14} /> {kind === 'project' ? 'Delete project…' : 'Delete chat and its workspace…'}
            </DropdownMenu.Item>
          </>
        )}
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

export default ProjectMenu
