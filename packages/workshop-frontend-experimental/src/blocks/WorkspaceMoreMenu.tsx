import { Fragment, type ReactNode } from 'react'
import {
  Bug01Icon, DashboardSquareAddIcon, DashboardSquareRemoveIcon, Delete02Icon, Link04Icon, LinkSquare02Icon, MailOpen01Icon, MoreHorizontalIcon, Notification01Icon,
  NotificationOff01Icon, PenIcon, PlusSignIcon, UserAdd01Icon, ViewOffSlashIcon,
} from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { type ButtonProps, DropdownMenu, LIST_ACTION } from '@gadgets/ui'
import { SidebarPinItem, type SidebarPinning } from './SidebarPinning'

/**
 * How the viewer takes a workspace out of their list: its owner deletes it, for everyone, and
 * whoever it was shared with removes it from their own list only, keeping their access.
 */
export type WorkspaceRemoval = 'delete' | 'dismiss'

/** What can be done to a workspace from its more menu, besides opening it: each left out for whoever may not. */
export type WorkspaceMoreActions = {
  /** Starts a chat in it. */
  onNewChat?: () => void
  /** Gives it another title, typed where its title is. */
  onRename?: (title: string) => void
  /** Invites people to it. */
  onInvite?: () => void
  /** Whether its notifications are muted for the viewer, and the way to mute or unmute them. */
  mute?: { muted: boolean; onMutedChange: (muted: boolean) => void }
  /** Opens Report feedback, filed from it. */
  onReportFeedback?: () => void
}

export type WorkspaceMoreMenuProps = Omit<WorkspaceMoreActions, 'onRename'> & {
  /** The workspace's title, for the menu's name. */
  title: string
  /** The workspace's address. Left out, as on its own page, it is neither opened nor copied from here. */
  href?: string
  /** Has its title typed where it is, which `WorkspaceMoreActions.onRename` then keeps. */
  onRename?: () => void
  /** Marks every chat in it read, while it has anything the viewer has not read. */
  onMarkRead?: () => void
  /** How the viewer may take it out of their list, and the way to ask, which asks first. */
  removal?: { kind: WorkspaceRemoval; onSelect: () => void }
  /** Whether it is pinned to the sidebar, and the way to pin or unpin it there. */
  sidebar?: SidebarPinning
  /** Whether it is starred (shown on the start page), and the way to toggle that. */
  star?: { starred: boolean; onStarredChange: (starred: boolean) => void }
  /** The trigger Button's variant: ghost over a list, as its star is. */
  triggerVariant?: ButtonProps['variant']
  /** Styles the button the menu opens from. */
  triggerClassName?: string
}

/** What `WorkspaceMoreItems` lists, for a workspace. */
export type WorkspaceMoreItemsProps = Omit<WorkspaceMoreMenuProps, 'title' | 'triggerVariant' | 'triggerClassName'>

const copyLink = (href: string) => {
  // Refused without permission, and missing on a page not served securely: nothing is copied.
  navigator.clipboard.writeText(new URL(href, window.location.href).href).catch(() => {})
}

// Each group's items, the groups with any apart by a line.
const grouped = (groups: ReactNode[][]) => {
  const shown = groups.map((items) => items.filter(Boolean)).filter((items) => items.length > 0)
  return shown.map((items, index) => (
    <Fragment key={index}>
      {index > 0 && <DropdownMenu.Separator />}
      {items}
    </Fragment>
  ))
}

/** Whether `WorkspaceMoreItems` has anything to list. */
export const hasWorkspaceMoreItems = (props: WorkspaceMoreItemsProps) => Object.values(props).some((value) => value !== undefined)

/**
 * What else can be done with a workspace, as an output's more menu has it (`LibraryMoreItems`):
 * start a chat in it, open it in another tab, or copy its link; pin it to the sidebar or add it to
 * the start page; rename it, invite people, mark it read while unread, or mute it; and after a
 * line, delete it or remove it from the list, whichever is the viewer's. In a `DropdownMenu` or a
 * `ContextMenu`.
 */
export const WorkspaceMoreItems = ({ href, onRename, sidebar, star, onNewChat, onInvite, onMarkRead, mute, onReportFeedback, removal }: WorkspaceMoreItemsProps) => grouped([
  [
    onNewChat && <DropdownMenu.Item key="chat" icon={PlusSignIcon} onSelect={onNewChat}>New chat</DropdownMenu.Item>,
    href && <DropdownMenu.Item key="tab" icon={LinkSquare02Icon} onSelect={() => window.open(href, '_blank', 'noopener')}>Open in new tab</DropdownMenu.Item>,
    href && <DropdownMenu.Item key="link" icon={Link04Icon} onSelect={() => copyLink(href)}>Copy link</DropdownMenu.Item>,
  ],
  [
    sidebar && <SidebarPinItem key="pin" {...sidebar} />,
    star && (
      <DropdownMenu.Item key="star" icon={star.starred ? DashboardSquareRemoveIcon : DashboardSquareAddIcon} onSelect={() => star.onStarredChange(!star.starred)}>
        {star.starred ? 'Remove from start page' : 'Add to start page'}
      </DropdownMenu.Item>
    ),
  ],
  [
    onRename && <DropdownMenu.Item key="rename" icon={PenIcon} onSelect={onRename}>Rename</DropdownMenu.Item>,
    onInvite && <DropdownMenu.Item key="invite" icon={UserAdd01Icon} onSelect={onInvite}>Invite user…</DropdownMenu.Item>,
    onMarkRead && <DropdownMenu.Item key="read" icon={MailOpen01Icon} onSelect={onMarkRead}>Mark as read</DropdownMenu.Item>,
    mute && (
      <DropdownMenu.Item key="mute" icon={mute.muted ? Notification01Icon : NotificationOff01Icon} onSelect={() => mute.onMutedChange(!mute.muted)}>
        {mute.muted ? 'Unmute' : 'Mute'}
      </DropdownMenu.Item>
    ),
  ],
  [onReportFeedback && <DropdownMenu.Item key="report" icon={Bug01Icon} onSelect={onReportFeedback}>Report feedback</DropdownMenu.Item>],
  [
    removal?.kind === 'delete' && <DropdownMenu.Item key="delete" icon={Delete02Icon} danger onSelect={removal.onSelect}>Delete workspace…</DropdownMenu.Item>,
    removal?.kind === 'dismiss' && <DropdownMenu.Item key="dismiss" icon={ViewOffSlashIcon} onSelect={removal.onSelect}>Remove from my list…</DropdownMenu.Item>,
  ],
])

/** `WorkspaceMoreItems`, from a button. */
export const WorkspaceMoreMenu = ({ title, triggerVariant = 'ghost', triggerClassName, ...items }: WorkspaceMoreMenuProps) => (
  <DropdownMenu
    icon={MoreHorizontalIcon}
    aria-label={`More for ${title}`}
    triggerVariant={triggerVariant}
    triggerClassName={cn(triggerVariant === 'ghost' && LIST_ACTION, triggerClassName)}
    align="end"
  >
    <WorkspaceMoreItems {...items} />
  </DropdownMenu>
)
