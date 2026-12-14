import { useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { CardAction, EditableTitle, LinkButton } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { ChatsPausedMark } from './ChatsPausedMark'
import { PinTrigger, type PinSource } from './pinDrag'
import { SidebarPinMark, type SidebarPinning } from './SidebarPinning'
import { MemberAvatars, type ListedMember } from './MemberAvatars'
import { StarButton } from './StarButton'
import { UnreadDot } from './UnreadDot'
import { WorkspaceMoreItems, hasWorkspaceMoreItems, type WorkspaceMoreActions, type WorkspaceMoreMenuProps } from './WorkspaceMoreMenu'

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

const CARD = 'flex flex-1 flex-col justify-between gap-8 rounded-3xl p-4 text-left text-base'
const HIGHLIGHT = 'group-hover:bg-kumo-contrast/5 group-has-focus-visible:bg-kumo-contrast/5 group-data-popup-open:bg-kumo-contrast/5'

/**
 * One workspace on the Workspaces page, as a card: its icon, and under it its title, on two lines
 * at most, then on one line when it was last active, after a dot while it has anything unread and a mark while its chats are not kept up to date and one while it is pinned to the sidebar, and, at its end, who has access to it. Pointed at, its star shows in its corner; a starred
 * one keeps its star. Right-clicked, or pressed and held on a touch screen, it has its more menu
 * (`WorkspaceMoreItems`). Renamed from there, its title is typed where it is, and the card opens
 * nothing until that is done.
 */
export const WorkspaceCard = ({ workspaceLabel, workspaceLook, title, time, members, memberCount, starred, onStarredChange, href, unread, chatsPaused, removal, sidebar, more, pin, onSelect }: WorkspaceCardProps) => {
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const { onRename, ...actions } = more ?? {}
  const editing = renaming && onRename !== undefined
  const items = { href, onOpen: onSelect, ...actions, onRename: onRename && (() => setRenaming(true)), onMarkRead: unread?.onMarkRead, removal, sidebar }
  const content = (name: ReactNode) => (
    <>
      <span data-pin-icon className="flex shrink-0"><WorkspaceIcon label={workspaceLabel} {...workspaceLook} /></span>
      <span className="flex min-w-0 flex-col gap-1 leading-snug">
        {name}
        {/* As tall as the pictures whether or not they are known yet, so that the title does not move when they are. */}
        <span className="flex h-5 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            {unread && <UnreadDot />}
            {chatsPaused && <ChatsPausedMark />}
            {sidebar?.pinned && <SidebarPinMark />}
            <span className="truncate text-sm text-kumo-subtle">{time}</span>
          </span>
          {members && members.length > 0 && <MemberAvatars members={members} count={memberCount} small />}
        </span>
      </span>
    </>
  )
  const card = (
    <div className="group relative flex flex-col rounded-3xl bg-kumo-tint [-webkit-touch-callout:none]">
      {editing ? (
        <div className={CARD}>
          {content(
            // Where the title was, as wide as the card: the field's own room is taken from its sides.
            <EditableTitle value={title} onRename={onRename} onEnd={() => setRenaming(false)} autoFocus aria-label="Title" placeholder="Untitled workspace" className="-mx-2.5 -my-1 block w-[calc(100%+1.25rem)] max-w-none font-medium text-kumo-default" />,
          )}
        </div>
      ) : (
        <PinTrigger source={pin}>
          <LinkButton
            href={href}
            onClick={onSelect}
            data-result
            // The whole card opens the workspace, apart from the buttons over it.
            // Focused, it is drawn as pointed at, all of it, rather than ringed short of its star.
            className={cn(CARD, HIGHLIGHT, 'outline-none')}
          >
            {content(<span className="line-clamp-2 font-medium wrap-anywhere text-kumo-default">{title}</span>)}
          </LinkButton>
        </PinTrigger>
      )}
      <span className="absolute top-2 right-2 flex">
        <CardAction shown={starred}>
          <StarButton title={title} starred={starred} onStarredChange={onStarredChange} />
        </CardAction>
      </span>
    </div>
  )
  if (!hasWorkspaceMoreItems(items)) return card
  return (
    // Not while it is being renamed, when a right-click is the field's own.
    <ContextMenu trigger={card} aria-label={`${title}, options`} open={menuOpen} onOpenChange={(open) => setMenuOpen(open && !editing)}>
      <WorkspaceMoreItems {...items} />
    </ContextMenu>
  )
}
