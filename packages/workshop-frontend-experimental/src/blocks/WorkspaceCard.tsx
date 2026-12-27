import { useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { EditableTitle, LinkButton } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { ChatsPausedMark } from './ChatsPausedMark'
import { PinTrigger, type PinSource } from './pinDrag'
import type { SidebarPinning } from './SidebarPinning'
import type { ListedMember } from './MemberAvatars'
import { WorkspaceMoreItems, hasWorkspaceMoreItems, type WorkspaceMoreActions, type WorkspaceMoreMenuProps } from './WorkspaceMoreMenu'
import { workspaceName } from './workspaceName'

export type WorkspaceCardProps = {
  workspaceLabel: string
  /** How its icon is drawn, when not as any workspace's is. */
  workspaceLook?: WorkspaceLook
  title: string
  /** When it was last active, as the list it is in puts it. */
  time?: string
  /** Everyone with access to it, the owner first, once that is known: the viewer alone, when nobody else has. */
  members?: ListedMember[]
  /** How many have access to it, when more than `members` lists. */
  memberCount?: number
  starred: boolean
  onStarredChange: (starred: boolean) => void
  /** The workspace's address, so that it can be opened in another tab. */
  href?: string
  /** Whether anything in it is unread, which a dot marks, and its more menu marks read. */
  unread?: { onMarkRead: () => void }
  /**
   * It is shared with the viewer, and its chats are not kept up to date for them until they open it
   * and confirm their access (`ChatsPausedMark`).
   */
  chatsPaused?: boolean
  /** How the viewer may take it out of their list, from its more menu. */
  removal?: WorkspaceMoreMenuProps['removal']
  /** Whether it is pinned to the sidebar, which a mark says, and the way to pin or unpin it there from its more menu. */
  sidebar?: SidebarPinning
  /** What else can be done to it from its more menu, for whoever may (`WorkspaceMoreItems`). */
  more?: WorkspaceMoreActions
  /** What dragging it to the sidebar pins (`workspacePinSource`): nothing, without it. */
  pin?: Omit<PinSource, 'from'>
  onSelect: () => void
}

const TILE = 'flex flex-1 flex-col items-center gap-2.5 rounded-2xl px-2 pt-4 pb-3 text-center transition-colors'

/**
 * One workspace on the Workspaces page, as a tile: its icon (with corner badges while unread or
 * paused) over its title on two lines at most. Right-clicked, or pressed and held on a touch
 * screen, it has its more menu (`WorkspaceMoreItems`).
 */
export const WorkspaceCard = ({ workspaceLabel, workspaceLook, title, starred, onStarredChange, href, unread, chatsPaused, removal, sidebar, more, pin, onSelect }: WorkspaceCardProps) => {
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename, ...actions } = more ?? {}
  const editing = renaming && onRename !== undefined
  const items = { href, ...actions, onRename: onRename && (() => setRenaming(true)), onMarkRead: unread?.onMarkRead, removal, sidebar, star: { starred, onStarredChange } }
  const content = (name: ReactNode) => (
    <>
      <span data-pin-icon className="relative flex shrink-0">
        <WorkspaceIcon label={workspaceLabel} {...workspaceLook} large />
        {chatsPaused && <ChatsPausedMark unnamed className="absolute -top-1 -right-1 rounded-full bg-kumo-tint" />}
        {unread && (
          <span aria-hidden="true" className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-kumo-brand ring-2 ring-kumo-tint" />
        )}
      </span>
      <span className="flex w-full min-w-0 flex-col items-center leading-snug">
        {name}
      </span>
    </>
  )
  const hasMenu = hasWorkspaceMoreItems(items)
  const card = (
    <div className="group relative flex flex-col rounded-2xl [-webkit-touch-callout:none] hover:bg-kumo-contrast/5 has-focus-visible:bg-kumo-contrast/5 data-popup-open:bg-kumo-contrast/5 has-data-popup-open:bg-kumo-contrast/5">
      {editing ? (
        <div className={TILE}>
          {content(
            <EditableTitle value={title} onRename={onRename} onEnd={() => setRenaming(false)} autoFocus aria-label="Title" placeholder="Untitled workspace" className="w-full max-w-none text-center text-sm/snug font-medium text-kumo-default" />,
          )}
        </div>
      ) : (
        <PinTrigger source={pin}>
          <LinkButton
            href={href}
            onClick={onSelect}
            aria-label={workspaceName({ title, unread: unread !== undefined, chatsPaused })}
            data-result
            className={cn(TILE, 'outline-none')}
          >
            {content(<span className="line-clamp-2 w-full text-sm/snug font-medium wrap-anywhere text-kumo-default">{title}</span>)}
          </LinkButton>
        </PinTrigger>
      )}
    </div>
  )
  if (!hasMenu) return card
  return (
    // Not while it is being renamed, when a right-click is the field's own.
    <ContextMenu trigger={card} aria-label={`${title}, options`} open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !editing)}>
      <WorkspaceMoreItems {...items} />
    </ContextMenu>
  )
}
