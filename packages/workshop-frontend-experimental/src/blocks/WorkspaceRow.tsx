import { useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { EditableTitle, LinkButton } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { ChatsPausedMark } from './ChatsPausedMark'
import { PinTrigger, type PinSource } from './pinDrag'
import { SidebarPinMark, type SidebarPinning } from './SidebarPinning'
import { MemberAvatars, type ListedMember } from './MemberAvatars'
import { RowAction } from './RowAction'
import { StarButton } from './StarButton'
import { UnreadDot } from './UnreadDot'
import { WorkspaceMoreItems, hasWorkspaceMoreItems, type WorkspaceMoreActions, type WorkspaceMoreMenuProps } from './WorkspaceMoreMenu'

export type WorkspaceRowProps = {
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

const ROW = 'flex min-w-0 flex-1 items-center gap-3 rounded-2xl py-3 pr-2.5 pl-3 text-left text-base'

/**
 * One workspace on the Workspaces page, on one line: its icon and title, a dot while it has
 * anything unread, a mark while its chats are not kept up to date and one while it is pinned to the sidebar, and at the far end who has access to it and when it was last active. Pointed at, its star slides out at the end; a starred one keeps
 * its star out. Right-clicked, or pressed and held on a touch screen, it has its more menu
 * (`WorkspaceMoreItems`). Renamed from there, its title is typed where it is, and the row opens
 * nothing until that is done. On a narrow screen the line has room for less: the time is left out.
 */
export const WorkspaceRow = ({ workspaceLabel, workspaceLook, title, time, members, memberCount, starred, onStarredChange, href, unread, chatsPaused, removal, sidebar, more, pin, onSelect }: WorkspaceRowProps) => {
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename, ...actions } = more ?? {}
  const items = { href, onOpen: onSelect, ...actions, onRename: onRename && (() => setRenaming(true)), onMarkRead: unread?.onMarkRead, removal, sidebar }
  const content = (name: ReactNode) => (
    <>
      <span data-pin-icon className="flex shrink-0"><WorkspaceIcon label={workspaceLabel} {...workspaceLook} /></span>
      {name}
      {unread && <UnreadDot />}
      {chatsPaused && <ChatsPausedMark />}
      {sidebar?.pinned && <SidebarPinMark />}
      {members && members.length > 0 && <MemberAvatars members={members} count={memberCount} />}
      {time && <span className="shrink-0 text-end text-kumo-subtle max-md:hidden">{time}</span>}
    </>
  )
  const row = (
    <div className="group relative flex items-center rounded-2xl pr-1.5 [-webkit-touch-callout:none] hover:bg-kumo-contrast/5 has-focus-visible:bg-kumo-contrast/5 data-popup-open:bg-kumo-contrast/5 has-data-popup-open:bg-kumo-contrast/5">
      {renaming && onRename ? (
        <div className={ROW}>
          {content(
            // Where the title was, as wide as the line: the field's own room is taken from its sides.
            <span className="min-w-0 flex-1">
              <EditableTitle value={title} onRename={onRename} onEnd={() => setRenaming(false)} autoFocus aria-label="Title" placeholder="Untitled workspace" className="-mx-2.5 -my-1 block w-[calc(100%+1.25rem)] max-w-none font-medium text-kumo-default" />
            </span>,
          )}
        </div>
      ) : (
        <PinTrigger source={pin}>
          <LinkButton
            href={href}
            onClick={onSelect}
            data-result
            // The whole row opens the workspace, apart from the buttons over it.
            // Focused, it is drawn as pointed at, all of it, rather than ringed short of its star.
            className={cn(ROW, "outline-none after:absolute after:inset-0 after:content-['']")}
          >
            {content(<span className="min-w-0 flex-1 truncate font-medium text-kumo-default">{title}</span>)}
          </LinkButton>
        </PinTrigger>
      )}
      <RowAction shown={starred}>
        <StarButton title={title} starred={starred} onStarredChange={onStarredChange} className="relative" />
      </RowAction>
    </div>
  )
  if (!hasWorkspaceMoreItems(items)) return row
  return (
    // Not while it is being renamed, when a right-click is the field's own.
    <ContextMenu trigger={row} aria-label={`${title}, options`} open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !renaming)}>
      <WorkspaceMoreItems {...items} />
    </ContextMenu>
  )
}
