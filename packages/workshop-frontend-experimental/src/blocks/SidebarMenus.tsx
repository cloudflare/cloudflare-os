import {
  Folder02Icon, LinkSquare02Icon, Notification01Icon, NotificationOff01Icon, PinIcon,
  PinOffIcon, PlusSignIcon, Tick02Icon, ViewOffSlashIcon,
} from '@/components/icons'
import { DropdownMenu } from '@gadgets/ui'
import { GadgetLookSubmenu, type GadgetLookChange } from './GadgetIconPicker'
import { MUTE_DURATIONS, type MuteDuration } from './muteDurations'
import type { PinnedApp } from './PinnedWorkspaces'
import type { SidebarChat } from './SidebarChatItem'

/** What can be done from the sidebar to what it lists, each only where it is given. */
export type SidebarActions = {
  onOpenWorkspace: (workspaceId: string) => void
  /** Pins a workspace, at a place among the pinned (`at`, else first), or unpins it. */
  onPinWorkspace?: (workspaceId: string, pinned: boolean, at?: number) => void
  /** Mutes a workspace, for a while or until it is unmuted, or unmutes it (`false`). */
  onMuteWorkspace?: (workspaceId: string, mute: MuteDuration | false) => void
  onMarkWorkspaceRead?: (workspaceId: string) => void
  onNewChat?: (workspaceId: string) => void
  /** Pins a chat to the top of the recent chats, or unpins it. */
  onPinChat?: (chat: SidebarChat, pinned: boolean) => void
  onMuteChat?: (chat: SidebarChat, muted: boolean) => void
  /** Takes a chat out of the sidebar, until it needs the viewer again. */
  onHideChat?: (chat: SidebarChat) => void
  /** Pins an app, by its `appPinKey`, at a place among everything pinned (`at`, else first), or unpins it. */
  onPinApp?: (app: Pick<PinnedApp, 'id' | 'title' | 'icon' | 'look'>, pinned: boolean, at?: number) => void
  /** An app's icon, to change from its menu: only for one the user can change the settings of. */
  changeAppIcon?: (app: Pick<PinnedApp, 'id' | 'title' | 'icon' | 'look'>) => GadgetLookChange | undefined
}

/** An app pinned to the sidebar, as its menu says it. */
export type MenuApp = PinnedApp

/** A workspace as its menu says it: whether it is pinned, muted, or has anything unread. */
export type MenuWorkspace = { id: string; pinned?: boolean; muted?: boolean; unread?: boolean; href?: string }

const openInNewTab = (href: string) => window.open(href, '_blank', 'noopener')

/** How long a workspace can be muted for, an item each. */
const MuteDurationItems = ({ onMute }: { onMute: (duration: MuteDuration) => void }) =>
  MUTE_DURATIONS.map(({ id, label }) => <DropdownMenu.Item key={id} onSelect={() => onMute(id)}>{label}</DropdownMenu.Item>)

// Beside a chat's own pin, the workspace's says whose it is.
const PinItem = ({ workspace, actions, named = false }: { workspace: MenuWorkspace; actions: SidebarActions; named?: boolean }) =>
  actions.onPinWorkspace && (
    <DropdownMenu.Item icon={workspace.pinned ? PinOffIcon : PinIcon} onSelect={() => actions.onPinWorkspace?.(workspace.id, !workspace.pinned)}>
      {named ? (workspace.pinned ? 'Unpin workspace' : 'Pin workspace') : workspace.pinned ? 'Unpin from sidebar' : 'Pin to sidebar'}
    </DropdownMenu.Item>
  )

/**
 * What a chat's menu in the sidebar has: opening it elsewhere and going to its workspace; pinning the
 * chat, pinning its workspace, and muting either, the workspace for a while or until it is
 * unmuted; and hiding it from the sidebar.
 */
export const ChatMenuItems = ({ chat, actions }: { chat: SidebarChat; actions: SidebarActions }) => {
  const workspace: MenuWorkspace = { id: chat.workspaceId, pinned: chat.workspacePinned, muted: chat.workspaceMuted }
  const chatMutable = actions.onMuteChat !== undefined && !chat.ghost && !chat.muted
  const workspaceMutable = actions.onMuteWorkspace !== undefined && !chat.workspaceMuted
  return (
    <>
      {chat.href && <DropdownMenu.Item icon={LinkSquare02Icon} onSelect={() => openInNewTab(chat.href!)}>Open in new tab</DropdownMenu.Item>}
      <DropdownMenu.Item icon={Folder02Icon} onSelect={() => actions.onOpenWorkspace(chat.workspaceId)}>Go to workspace</DropdownMenu.Item>
      <DropdownMenu.Separator />
      {actions.onPinChat && (
        <DropdownMenu.Item icon={chat.pinned ? PinOffIcon : PinIcon} onSelect={() => actions.onPinChat?.(chat, !chat.pinned)}>
          {chat.pinned ? 'Unpin chat' : 'Pin chat'}
        </DropdownMenu.Item>
      )}
      <PinItem workspace={workspace} actions={actions} named />
      {/* What is muted is unmuted as it is; the rest is muted from one item. */}
      {actions.onMuteChat && !chat.ghost && chat.muted && <DropdownMenu.Item icon={Notification01Icon} onSelect={() => actions.onMuteChat?.(chat, false)}>Unmute chat</DropdownMenu.Item>}
      {actions.onMuteWorkspace && chat.workspaceMuted && <DropdownMenu.Item icon={Notification01Icon} onSelect={() => actions.onMuteWorkspace?.(chat.workspaceId, false)}>Unmute workspace</DropdownMenu.Item>}
      {(chatMutable || workspaceMutable) && (
        <DropdownMenu.Submenu label="Mute" icon={NotificationOff01Icon}>
          {chatMutable && <DropdownMenu.Item onSelect={() => actions.onMuteChat?.(chat, true)}>This chat</DropdownMenu.Item>}
          {chatMutable && workspaceMutable && <DropdownMenu.Separator />}
          {/* The workspace for one of these, which the line over them says they are of. */}
          {workspaceMutable && (
            <>
              <DropdownMenu.Label>This workspace</DropdownMenu.Label>
              <MuteDurationItems onMute={(duration) => actions.onMuteWorkspace?.(chat.workspaceId, duration)} />
            </>
          )}
        </DropdownMenu.Submenu>
      )}
      {/* One not among the recent chats is muted from the chat itself, and has nothing to hide. */}
      {actions.onHideChat && !chat.ghost && (
        <>
          <DropdownMenu.Separator />
          <DropdownMenu.Item icon={ViewOffSlashIcon} onSelect={() => actions.onHideChat?.(chat)}>Hide from sidebar</DropdownMenu.Item>
        </>
      )}
    </>
  )
}

/** What a pinned app's menu in the sidebar has: opening it elsewhere, changing its icon, and unpinning it. */
export const AppMenuItems = ({ app, actions }: { app: MenuApp; actions: SidebarActions }) => {
  const changeIcon = actions.changeAppIcon?.(app)
  return (
    <>
      {app.href && <DropdownMenu.Item icon={LinkSquare02Icon} onSelect={() => openInNewTab(app.href!)}>Open in new tab</DropdownMenu.Item>}
      {changeIcon && <GadgetLookSubmenu {...changeIcon} />}
      {(app.href || changeIcon) && actions.onPinApp && <DropdownMenu.Separator />}
      {actions.onPinApp && <DropdownMenu.Item icon={PinOffIcon} onSelect={() => actions.onPinApp?.(app, false)}>Unpin from sidebar</DropdownMenu.Item>}
    </>
  )
}

/**
 * What a workspace's menu in the sidebar has: opening it elsewhere, a new chat in it, marking it
 * read, pinning it, and muting it for a while or until it is unmuted.
 */
export const WorkspaceMenuItems = ({ workspace, actions }: { workspace: MenuWorkspace; actions: SidebarActions }) => (
  <>
    {workspace.href && <DropdownMenu.Item icon={LinkSquare02Icon} onSelect={() => openInNewTab(workspace.href!)}>Open in new tab</DropdownMenu.Item>}
    {actions.onNewChat && <DropdownMenu.Item icon={PlusSignIcon} onSelect={() => actions.onNewChat?.(workspace.id)}>New chat here</DropdownMenu.Item>}
    {actions.onMarkWorkspaceRead && workspace.unread && (
      <DropdownMenu.Item icon={Tick02Icon} onSelect={() => actions.onMarkWorkspaceRead?.(workspace.id)}>Mark all as read</DropdownMenu.Item>
    )}
    <DropdownMenu.Separator />
    <PinItem workspace={workspace} actions={actions} />
    {actions.onMuteWorkspace && (workspace.muted
      ? <DropdownMenu.Item icon={Notification01Icon} onSelect={() => actions.onMuteWorkspace?.(workspace.id, false)}>Unmute workspace</DropdownMenu.Item>
      : (
          <DropdownMenu.Submenu label="Mute workspace" icon={NotificationOff01Icon}>
            <DropdownMenu.Label>Approval requests still come through</DropdownMenu.Label>
            <MuteDurationItems onMute={(duration) => actions.onMuteWorkspace?.(workspace.id, duration)} />
          </DropdownMenu.Submenu>
        ))}
  </>
)
