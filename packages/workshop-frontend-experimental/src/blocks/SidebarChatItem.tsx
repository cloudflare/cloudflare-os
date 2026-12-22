import { motion, useTransform } from 'motion/react'
import { cn } from '@cloudflare/kumo/utils'
import { LinkButton } from '@gadgets/ui'
import { PinIcon, PinOffIcon } from '@/components/icons'
import { ShimmerText } from '@/components/ShimmerText'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { FOCUS_RING } from '@/components/focusRing'
import { TypingDots } from './TypingDots'
import { UnreadDot } from './UnreadDot'
import { useSwipeAction } from './useSwipeAction'

/** One of the viewer's recent chats, as the sidebar lists it. */
export type SidebarChat = {
  /** Unique among the chats listed: its workspace's id and its own. */
  id: string
  workspaceId: string
  title: string
  workspaceTitle: string
  workspaceLabel: string
  /** How its workspace's icon is drawn, when not as any workspace's is. */
  workspaceLook?: WorkspaceLook
  /** Its latest message as plain words. */
  preview?: string
  /** Its latest message is still being read: its second line says so, shimmering, until it is. */
  previewLoading?: boolean
  /** Who said it, where that is not the chat's own assistant: "Maya", "You". */
  speaker?: string
  /** Its agent is at work. */
  working?: boolean
  unread?: boolean
  /** The viewer pinned it to the top of the list, as its menu says, and its row marks. */
  pinned?: boolean
  /** The viewer muted it, as its menu says: it is then not marked unread. */
  muted?: boolean
  /** The viewer muted its workspace, as above. */
  workspaceMuted?: boolean
  /** Its workspace is pinned to the sidebar. */
  workspacePinned?: boolean
  /** The chat's address, so that it can be opened in another tab. */
  href?: string
  /** Its workspace's address. */
  workspaceHref?: string
  /**
   * Not among the recent chats: the one open, or one left that something was said in, listed first
   * for as long as it is. `quiet`, nothing was said in it since it was opened, and it is drawn faintly.
   */
  ghost?: 'quiet' | 'active'
}

export type SidebarChatItemProps = SidebarChat & {
  selected?: boolean
  /** Its menu is open: it keeps the hover while the pointer is in the menu. */
  menuOpen?: boolean
  onSelect: () => void
  /** Swiping the row leftward pins it, or unpins it if it is pinned. With none, it does not swipe. */
  onTogglePinned?: () => void
  /** Without its workspace's icon, as in a card of one workspace's chats, where it would say it again. */
  compact?: boolean
  /** Omit the workspace icon and workspace name when the sidebar is already scoped to one workspace. */
  hideWorkspace?: boolean
}

// The ring that cuts the marks out of the icon, in the sidebar's colour, and in the row's while it is
// pointed at or current, which lays a little of the contrast colour over it (`bg-kumo-fill`).
const CUT = 'ring-kumo-canvas group-hover/chat:ring-[color-mix(in_srgb,var(--color-kumo-canvas)_96%,var(--color-kumo-contrast))] group-data-underlay/chat:ring-[color-mix(in_srgb,var(--color-kumo-canvas)_96%,var(--color-kumo-contrast))]'
// Between the row swiped aside and the action uncovered behind it, and that and the row's end.
const GAP = 6
// How wide the pill is before its icon, 16px, fits in it with room either side.
const ICON_FITS = 28

/**
 * What a row swiped aside uncovers at its end: a pill as wide as the room it leaves, whose pin
 * fades in once it fits, and is filled, on a darker pill, once letting go would pin (`armed`).
 * The list's surfaces leave a row while it is swiped (`useWorkspaceUnderlay`), so it is on the bare list.
 */
const SwipeAction = ({ x, armed, pinned }: { x: ReturnType<typeof useSwipeAction>['x']; armed: boolean; pinned: boolean }) => {
  const width = useTransform(x, (offset) => Math.max(0, -offset - GAP * 2))
  // Stepped here and eased by CSS, so that it fades once rather than following the pointer.
  const opacity = useTransform(width, (room) => (room >= ICON_FITS ? 1 : 0))
  const Icon = pinned ? PinOffIcon : PinIcon
  return (
    <span aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-end" style={{ paddingInlineEnd: GAP }}>
      <motion.span
        style={{ width }}
        className={cn(
          'flex h-[calc(100%-8px)] items-center justify-center overflow-hidden rounded-xl transition-colors duration-150',
          armed ? 'bg-kumo-contrast text-kumo-inverse' : 'bg-kumo-fill text-kumo-subtle',
        )}
      >
        <motion.span style={{ opacity }} className="flex transition-opacity duration-150 motion-reduce:transition-none">
          <Icon weight={armed ? 'fill' : 'regular'} className="size-4" />
        </motion.span>
      </motion.span>
    </span>
  )
}

/**
 * One of the viewer's recent chats in the sidebar: its workspace's icon, and beside it its
 * workspace's name over its title. Its activity is marked at the icon's corner: dots hopping while
 * its agent is at work (`TypingDots`, as a workspace's list of chats has them on its picture), or
 * else the dot while anything is unread, unless it is muted; a pinned one has a pin at its end.
 * With `onTogglePinned` it is swiped leftward to pin or unpin it, as a notification is swiped on a
 * phone (`useSwipeAction`). `compact`, with no icon, it is its title over its latest message, which
 * is "Typing…", shimmering, while it works, and the unread dot is at its end.
 */
export const SidebarChatItem = ({
  id,
  title,
  workspaceTitle,
  workspaceLabel,
  workspaceLook,
  preview,
  previewLoading,
  speaker,
  working,
  unread,
  pinned = false,
  muted,
  workspaceMuted,
  ghost,
  selected,
  menuOpen,
  href,
  onSelect,
  onTogglePinned,
  compact = false,
  hideWorkspace = false,
}: SidebarChatItemProps) => {
  const quiet = muted || workspaceMuted
  const said = preview && (speaker ? `${speaker}: ${preview}` : preview)
  const swipe = useSwipeAction(compact ? undefined : onTogglePinned)
  const swiped = swipe.state !== 'idle'
  return (
    <LinkButton
      href={href}
      data-chat-key={id}
      data-menu-open={menuOpen || undefined}
      data-ghost={ghost}
      data-swiping={swiped || undefined}
      onClick={onSelect}
      onPointerDown={swipe.onPointerDown}
      aria-current={selected || undefined}
      className={cn(
        // A rectangular hit area keeps hover stable at the rounded corners as the underlay grows.
        "relative after:absolute after:inset-0 after:content-['']",
        'group/chat block w-full text-left not-data-underlay:not-data-swiping:hover:bg-kumo-fill', FOCUS_RING,
        // In a card, as small as a menu's lines.
        compact ? 'rounded-xl text-sm hover:bg-kumo-fill' : hideWorkspace ? 'rounded-xl text-sm' : 'rounded-2xl text-base',
        selected && 'not-data-underlay:not-data-swiping:bg-kumo-fill',
        // A finger swiping sideways is the row's, scrolling the list up and down the browser's.
        onTogglePinned && !compact && 'touch-pan-y',
        // Swiped aside, it goes under its own rounded edge rather than the list's.
        swiped && 'overflow-hidden',
      )}
    >
      {swiped && <SwipeAction x={swipe.x} armed={swipe.state === 'armed'} pinned={pinned} />}
      <motion.span
        style={{ x: swipe.x }}
        className={cn(
          'relative flex items-center',
          compact ? 'gap-3 rounded-xl px-2 py-1.5' : hideWorkspace ? 'gap-2.5 rounded-xl px-3 py-2' : 'gap-3 rounded-2xl px-3 py-3 pr-4',
          // Swiped aside, it carries its surface with it, off the list's.
          swiped && 'bg-kumo-fill',
          // Faint, as only passing through, coming in whole once something is said in it.
          '*:transition-opacity *:duration-300',
          ghost === 'quiet' && '*:opacity-70',
        )}
      >
        {!compact && !hideWorkspace && (
          <span data-pin-icon className="relative flex shrink-0">
            <WorkspaceIcon label={workspaceLabel} {...workspaceLook} />
            {working
              ? <TypingDots className={cn('absolute -end-1.5 -bottom-1 h-3.5 rounded-full bg-kumo-base px-1 text-kumo-subtle ring-2 inset-ring inset-ring-kumo-line', CUT)} />
              : unread && !quiet && (
                  <span className={cn('absolute -end-1 -bottom-1 flex rounded-full ring-2', CUT)}>
                    <UnreadDot large />
                  </span>
                )}
          </span>
        )}
        {compact
          ? (
              <span className="flex min-w-0 flex-1 flex-col leading-snug">
                <span className="truncate font-medium text-kumo-default">{title}</span>
                {working
                  // Where there is no icon to mark, its second line says it while it works.
                  ? <ShimmerText className="truncate text-xs text-kumo-subtle">Typing…</ShimmerText>
                  : !said && previewLoading
                    ? <ShimmerText className="truncate text-xs text-kumo-subtle">Loading…</ShimmerText>
                    : <span className="truncate text-xs text-kumo-subtle">{said}</span>}
              </span>
            )
          : hideWorkspace
            ? (
                <span className="flex min-w-0 flex-1 items-center gap-2 leading-snug">
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate text-kumo-default transition-[font-weight] duration-300 ease-out motion-reduce:transition-none',
                      unread && !quiet ? 'font-medium' : 'font-normal',
                    )}
                  >
                    {title}
                  </span>
                  {working
                    ? <TypingDots className="h-3.5 shrink-0 rounded-full bg-kumo-base px-1 text-kumo-subtle inset-ring inset-ring-kumo-line" />
                    : unread && !quiet && <UnreadDot />}
                </span>
              )
            : (
                <span className="flex min-w-0 flex-1 flex-col leading-snug">
                  <span className="truncate text-kumo-subtle text-sm">{workspaceTitle}</span>
                  {/* Medium while unread, easing to regular as it is read, along the variable font's weight. */}
                  <span
                    className={cn(
                      'truncate text-kumo-default transition-[font-weight] duration-300 ease-out motion-reduce:transition-none',
                      unread && !quiet ? 'font-medium' : 'font-normal',
                    )}
                  >
                    {title}
                  </span>
                </span>
              )}
        {/* At the end of the row, in the middle of its two lines. */}
        {compact && unread && !quiet && <UnreadDot />}
        {!compact && pinned && <PinIcon weight="fill" role="img" aria-label="Pinned" className="size-3.5 shrink-0 text-kumo-subtle" />}
      </motion.span>
    </LinkButton>
  )
}
