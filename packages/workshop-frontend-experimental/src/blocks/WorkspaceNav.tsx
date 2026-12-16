import { useLayoutEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { ContextMenu } from '@/components/ContextMenu'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { NewWorkspaceRow } from './NewWorkspaceRow'
import { AppPinIcon } from './AppPinIcon'
import { PinnedWorkspaces, placeAmongTiles, tileIconIn, tileKey, type PinnedApp } from './PinnedWorkspaces'
import { SidebarChatItem, type SidebarChat } from './SidebarChatItem'
import { AppMenuItems, ChatMenuItems, WorkspaceMenuItems, type MenuApp, type MenuWorkspace, type SidebarActions } from './SidebarMenus'
import { WorkspaceListItem, type WorkspaceListItemProps } from './WorkspaceListItem'
import { WorkspaceRailItem } from './WorkspaceRailItem'
import { AppRailItem } from './AppRailItem'
import { DropdownMenu, useScrollFadeFallback } from '@gadgets/ui'
import { heldOrder, sameOrder } from './heldOrder'
import { useRowSlide } from './useRowSlide'
import { railWorkspacesOf, type RailWorkspace } from './railWorkspaces'
import { appOfPinKey, workspaceOfPinKey, workspacePinKey } from '@/prefs/pinKeys'
import { PinDragScope, usePinDrag, usePinTrigger, usePinZone, type PinSource } from './pinDrag'
import { useWorkspaceUnderlay } from './useWorkspaceUnderlay'

export type SidebarWorkspace = Omit<WorkspaceListItemProps, 'selected' | 'onSelect'> & {
  id: string
  /** Pinned to the sidebar, as its menu says. */
  pinned?: boolean
  /** The viewer muted it, as its menu says. */
  muted?: boolean
}

/** Something pinned to the sidebar: a workspace, or an app (`actions.onPinApp`). */
export type SidebarPin = { kind: 'workspace'; workspace: SidebarWorkspace } | { kind: 'app'; app: PinnedApp }

export type WorkspaceNavProps = {
  /** What is pinned to the sidebar, workspaces and apps among each other in the user's order, as tiles over everything else in it (`PinnedWorkspaces`). */
  pinned?: SidebarPin[]
  /** Puts what is pinned in another order, giving their keys (`prefs/pinKeys.ts`) in the new one. */
  onReorderPinned?: (keys: string[]) => void
  /** The pinned app that is open, by its id. */
  selectedAppId?: string
  onSelectApp?: (id: string) => void
  /** Workspaces listed as rows before the chats: in the app, the latest, while there is nothing else to list. */
  workspaces: SidebarWorkspace[]
  selectedWorkspaceId?: string
  onSelectWorkspace: (id: string) => void
  /** The viewer's recent chats, listed after the workspaces. */
  chats?: SidebarChat[]
  /** The chat that is open. */
  selectedChatId?: string
  onSelectChat?: (chat: SidebarChat) => void
  /** What a row's menu, opened by right-clicking it or pressing and holding it, does. With none, a row has no menu. */
  actions?: SidebarActions
  /** Shown in place of the list when there is nothing to list. Not on the rail, which has no room. */
  notice?: string
  /**
   * There are no workspaces: a row where the first would be, which starts a chat, as a chat makes
   * one (`NewWorkspaceRow`), with where that is (`href`).
   */
  empty?: { onNewWorkspace: () => void; href?: string; current?: boolean }
  /** Each workspace is its icon alone, on the collapsed sidebar's rail. */
  rail?: boolean
  /** The pinned tiles are their icons alone (`PinnedWorkspaces`' `compact`). Not on the rail, which has none. */
  compactPins?: boolean
  /** What scrolls fades out at either end while there is more that way (`.sidebar-fade`). */
  fades?: boolean
}

type MenuTarget = { kind: 'chat'; chat: SidebarChat } | { kind: 'workspace'; workspace: MenuWorkspace } | { kind: 'app'; app: MenuApp }

/**
 * Rows that share one highlight between the selected row and the one pointed at (see
 * `useWorkspaceUnderlay`), the rows being its children that match `rows`. They slide to a new
 * place, the highlight with them, and new ones fade in (`useRowSlide`).
 */
/**
 * Whether the tiles' area is taller than half the nav, when it scrolls with the list. The nav is
 * measured without the room it has around it only while it scrolls, so that being tall does not
 * depend on having been.
 */
const pinsAreTall = (area: HTMLElement, nav: HTMLElement) => {
  const { paddingTop, paddingBottom } = getComputedStyle(nav)
  return area.offsetHeight > (nav.clientHeight - Number.parseFloat(paddingTop) - Number.parseFloat(paddingBottom)) / 2
}

// The keys that scroll, or move the focus along the list, which scrolls to it.
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Tab'])

/**
 * Hears of the user scrolling `scroller` themselves, by a wheel, a finger or a key that scrolls.
 * No other key: a shortcut of a letter pressed meanwhile scrolls nothing. It has no scrollbar to press.
 */
const onOwnScroll = (scroller: HTMLElement, heard: () => void) => {
  const onKey = (event: KeyboardEvent) => {
    // With whatever is held down with it: Ctrl and Home scroll to the top as Home does.
    if (SCROLL_KEYS.has(event.key)) heard()
  }
  scroller.addEventListener('wheel', heard, { passive: true })
  scroller.addEventListener('touchmove', heard, { passive: true })
  scroller.addEventListener('keydown', onKey)
  return () => {
    scroller.removeEventListener('wheel', heard)
    scroller.removeEventListener('touchmove', heard)
    scroller.removeEventListener('keydown', onKey)
  }
}

const RowGroup = ({ rows, rail, children }: { rows: string; rail: boolean; children: ReactNode }) => {
  const { listRef, underlayRef, hoverUnderlayRef } = useWorkspaceUnderlay(rows)
  useRowSlide(listRef, rows, [underlayRef, hoverUnderlayRef])
  // On the rail, a tint of the text colour: black at 8%, white in dark mode.
  const underlay = cn('pointer-events-none absolute inset-x-0 top-0 -z-10 h-0', rail ? 'rounded-xl bg-kumo-contrast/8' : 'rounded-2xl bg-kumo-fill')
  return (
    <div ref={listRef} className="relative isolate flex shrink-0 flex-col">
      <div ref={underlayRef} aria-hidden="true" className={underlay} />
      <div ref={hoverUnderlayRef} aria-hidden="true" className={underlay} />
      {children}
    </div>
  )
}

/**
 * The sidebar's list: the pinned workspaces and apps, as tiles, then the workspaces given as rows,
 * then the viewer's recent chats, each under its workspace's icon, the pinned first. A chat swiped
 * leftward is pinned or unpinned. A row is dragged with a mouse onto the tiles to pin its
 * workspace, which its icon, jiggling, follows the pointer for; the tiles are where anything
 * dragged to be pinned from elsewhere in the app is let go of too, an app among the apps
 * (`PinDragProvider`, which it makes where there is none around it). The chats keep their order while the list is pointed at, focused or
 * has a menu open, so that nothing moves from under the pointer; what changed meanwhile takes its
 * place once it is left. A row's menu is opened by right-clicking it, or pressing and holding it on
 * a touch screen. On the rail, each workspace and app is its icon, the pinned ones first, in the
 * tiles' order, and then the workspaces the chats are in, a workspace with a card of its chats
 * beside it while it is pointed at. Give it a `key` that changes with `rail`: the highlights
 * measure the rows they started with.
 */
export const WorkspaceNav = (props: WorkspaceNavProps) => (
  <PinDragScope>
    <WorkspaceNavList {...props} />
  </PinDragScope>
)

const WorkspaceNavList = ({
  pinned = [],
  onReorderPinned,
  selectedAppId,
  onSelectApp,
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  chats = [],
  selectedChatId,
  onSelectChat,
  actions,
  notice,
  empty,
  rail = false,
  compactPins = false,
  fades = false,
}: WorkspaceNavProps) => {
  const navRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pinnedWorkspaces = pinned.flatMap((pin) => (pin.kind === 'workspace' ? [pin.workspace] : []))
  const pinnedApps = pinned.flatMap((pin) => (pin.kind === 'app' ? [pin.app] : []))

  const [pointed, setPointed] = useState(false)
  const [focused, setFocused] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  // What the menu is of, kept while it closes.
  const [menu, setMenu] = useState<MenuTarget>()
  const pressed = useRef<MenuTarget>(undefined)
  // What is not among the recent chats is first whatever is held (`SidebarChat.ghost`), and one
  // that comes to be among them while it is held stays where it was. The pinned come next, in
  // their order whatever is held, so that one pinned or unpinned goes to its place at once.
  const ghostKeys = chats.filter(({ ghost }) => ghost).map(({ id }) => id)
  const pinnedKeys = chats.filter((chat) => !chat.ghost && chat.pinned).map(({ id }) => id)
  const keys = chats.filter((chat) => !chat.ghost && !chat.pinned).map(({ id }) => id)
  const [shown, setShown] = useState([...ghostKeys, ...pinnedKeys, ...keys])
  const held = pointed || focused || menuOpen
  const fixed = new Set([...ghostKeys, ...pinnedKeys])
  const order = [...ghostKeys, ...pinnedKeys, ...(held ? heldOrder(shown.filter((key) => !fixed.has(key)), keys) : keys)]
  if (!sameOrder(order, shown)) setShown(order)
  const byId = new Map(chats.map((chat) => [chat.id, chat]))
  const ordered = order.map((key) => byId.get(key)!)

  // What a right-click or a press is on: a chat, or a workspace, as it is listed.
  const targetOf = (element: EventTarget | null): MenuTarget | undefined => {
    if (!(element instanceof Element)) return undefined
    const chatId = element.closest('[data-chat-key]')?.getAttribute('data-chat-key')
    const chat = chatId ? byId.get(chatId) : undefined
    if (chat) return { kind: 'chat', chat }
    const appId = element.closest('[data-app-id]')?.getAttribute('data-app-id')
    const app = appId ? pinnedApps.find(({ id }) => id === appId) : undefined
    if (app) return { kind: 'app', app }
    const workspaceId = element.closest('[data-workspace-id]')?.getAttribute('data-workspace-id')
    if (!workspaceId) return undefined
    const listed = [...pinnedWorkspaces, ...workspaces].find(({ id }) => id === workspaceId)
    const fromChats = ordered.find((each) => each.workspaceId === workspaceId)
    return {
      kind: 'workspace',
      workspace: listed
        ? { id: workspaceId, pinned: listed.pinned, muted: listed.muted, unread: listed.unread, href: listed.href }
        : { id: workspaceId, pinned: fromChats?.workspacePinned, muted: fromChats?.workspaceMuted, unread: ordered.some((each) => each.workspaceId === workspaceId && each.unread), href: fromChats?.workspaceHref },
    }
  }
  const press = (event: SyntheticEvent) => {
    pressed.current = targetOf(event.target)
  }

  // A chat swiped leftward is pinned or unpinned, a ghost included, which is then listed as the pinned are.
  const swipes = !rail && actions?.onPinChat !== undefined

  // What dragging a row pins: its workspace, which the area does not take where that is pinned
  // already. A tile is moved, or unpinned.
  const tileKeys = pinned.map(tileKey)
  const pinSourceOf = (element: Element): PinSource | undefined => {
    if (rail) return undefined
    const from = element.closest('[data-pin-key], [data-chat-key], [data-workspace-id]')?.querySelector('[data-pin-icon]')
    const key = element.closest('[data-pin-drop] [data-pin-key]')?.getAttribute('data-pin-key')
    const tile = key ? pinned.find((pin) => tileKey(pin) === key) : undefined
    if (tile?.kind === 'app') return actions?.onPinApp && { key: tileKey(tile), ghost: <AppPinIcon icon={tile.app.icon} medium={compactPins} />, pinned: true, from, app: tile.app }
    if (!actions?.onPinWorkspace) return undefined
    if (tile) return { key: tileKey(tile), ghost: <WorkspaceIcon label={tile.workspace.workspaceLabel} {...tile.workspace.workspaceLook} large={!compactPins} />, pinned: true, from }
    const chatId = element.closest('[data-chat-key]')?.getAttribute('data-chat-key')
    const chat = chatId ? byId.get(chatId) : undefined
    const workspaceId = chat?.workspaceId ?? element.closest('[data-workspace-id]')?.getAttribute('data-workspace-id')
    if (!workspaceId) return undefined
    const workspace = workspaces.find(({ id }) => id === workspaceId)
    const look = chat ?? workspace
    return look && { key: workspacePinKey(workspaceId), ghost: <WorkspaceIcon label={look.workspaceLabel} {...look.workspaceLook} large />, swipes: chat !== undefined && swipes, from }
  }
  const pinTrigger = usePinTrigger(pinSourceOf)
  const dropRef = useRef<HTMLDivElement>(null)
  usePinZone({
    has: (key) => tileKeys.includes(key),
    // Among the tiles as they are laid out without the one being dragged, whatever each is.
    place: (_, x, y) => {
      // Only where they are seen: scrolling with the list, some may be under the header or footer,
      // where letting go unpins.
      const seen = navRef.current?.getBoundingClientRect()
      const hidden = seen !== undefined && (x < seen.left || x > seen.right || y < seen.top || y > seen.bottom)
      const at = hidden ? undefined : placeAmongTiles(dropRef.current, x, y)
      return rail || at === undefined ? { over: false, at: 0 } : { over: true, at }
    },
    drop: (source, at) => {
      if (source.pinned) {
        const moved = tileKeys.filter((key) => key !== source.key)
        moved.splice(at, 0, source.key)
        return onReorderPinned?.(moved)
      }
      const workspaceId = workspaceOfPinKey(source.key)
      if (workspaceId) return actions?.onPinWorkspace?.(workspaceId, true, at)
      if (source.app) actions?.onPinApp?.({ id: source.key, ...source.app }, true, at)
    },
    unpin: (source) => {
      const workspaceId = workspaceOfPinKey(source.key)
      if (workspaceId) return actions?.onPinWorkspace?.(workspaceId, false)
      if (appOfPinKey(source.key)) actions?.onPinApp?.({ id: source.key, title: source.app?.title ?? '' }, false)
    },
    tileIcon: (key) => tileIconIn(dropRef.current, key),
  })
  const drag = usePinDrag()

  // Taller than half the sidebar's list, the tiles would leave little room under them, or none, and
  // push what is pinned out of reach: they scroll with the list then, rather than over it.
  const [pinsTall, setPinsTall] = useState(false)
  useLayoutEffect(() => {
    const area = dropRef.current
    const nav = navRef.current
    if (rail || !area || !nav) return
    const measure = () => setPinsTall(pinsAreTall(area, nav))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    observer.observe(nav)
    return () => observer.disconnect()
  }, [rail])
  // Making the tiles compact, or not, can change which of the two scrolls, and what starts to
  // scroll starts at its top: the list is put back where it was in what is seen of it, so that the
  // row at its top is still there, and one that has the focus stays in sight.
  const keepPlace = useRef<number>(undefined)
  // Scrolls a row, or a tile where the tiles scroll, that is past either end of what is seen back into it.
  const intoSight = (element: Element) => {
    const scroller = pinsTall ? navRef.current : scrollRef.current
    if (!scroller?.contains(element)) return
    const seen = scroller.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    if (box.top < seen.top) scroller.scrollTop -= seen.top - box.top
    else if (box.bottom > seen.bottom) scroller.scrollTop += box.bottom - seen.bottom
  }
  // How far the list's first row is under the top of what scrolls, wherever it is scrolled to.
  const listTop = (scroller: HTMLElement | null) => {
    const row = scrollRef.current?.querySelector('[data-chat-key], [data-workspace-id]')
    return row && scroller ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top : undefined
  }
  // Holds the list's first row as far under the top of what scrolls as `to`, until the tiles' area
  // has reached its new height (`PinnedWorkspaces`): scrolling with the list, it takes the list
  // with it all the way there, and what scrolls may be too short at first to be scrolled as far.
  const hold = (to: number | undefined) => {
    const scroller = pinsTall ? navRef.current : scrollRef.current
    const pins = dropRef.current?.parentElement
    const growing = pins?.parentElement
    if (to === undefined || !scroller || !pins || !growing) return undefined
    const settle = () => {
      const at = listTop(scroller)
      if (at === undefined) return true
      scroller.scrollTop += at - to
      if (pinsTall && growing.offsetHeight !== pins.offsetHeight) return false
      // What the keyboard gave the focus comes before the list's place: a tile that is now scrolled
      // away, too. Not what was only clicked, which may have been scrolled away from since.
      const active = document.activeElement
      if (active?.matches(':focus-visible')) intoSight(active)
      return true
    }
    if (settle()) return undefined
    const observer = new ResizeObserver(() => {
      if (settle()) stop()
    })
    // The list is theirs once they scroll it themselves: it is not put back from where they took it.
    const unlisten = onOwnScroll(scroller, () => stop())
    const stop = () => {
      observer.disconnect()
      unlisten()
    }
    observer.observe(growing)
    return stop
  }
  const density = useRef(compactPins)
  useLayoutEffect(() => {
    const area = dropRef.current
    const nav = navRef.current
    // Only as the tiles are made compact or not: what else makes them tall leaves the list at its top.
    if (density.current === compactPins || rail || !area || !nav) return
    // Now, rather than once the area is seen to have another size, which is after it is drawn:
    // the list is still scrolled as it was, and the tiles' area has yet to start for its new height.
    const scroller = pinsTall ? nav : scrollRef.current
    const top = listTop(scroller)
    // Only a list that was scrolled, and in sight: one at its top stays there, under the tiles, and
    // while there is nothing but tiles to see, a row that is not seen has no place to be kept.
    const to = scroller && scroller.scrollTop > 0 && top !== undefined && top < scroller.clientHeight ? top : undefined
    const tall = pinsAreTall(area, nav)
    // Still scrolling with the list, they are taller or shorter over it all the same, and not
    // every browser keeps what is under them where it was.
    if (tall === pinsTall) return hold(to)
    keepPlace.current = to
    setPinsTall(tall)
  }, [compactPins])
  useLayoutEffect(() => {
    const to = keepPlace.current
    keepPlace.current = undefined
    // With no place to keep, what scrolls now starts at its top, not where it was last left when it scrolled.
    const scroller = pinsTall ? navRef.current : scrollRef.current
    if (to === undefined && scroller) scroller.scrollTop = 0
    return hold(to)
  }, [pinsTall])
  // The tiles' area takes a moment to reach the height its new density gives it, and the room left
  // the list changes with it: a row or a tile the keyboard gave the focus is kept in sight until it
  // has, which is after the focus was given back to it, if that was at once. Only then: the list
  // growing by a chat, say, leaves what was scrolled away from where it is.
  const sight = useRef(intoSight)
  sight.current = intoSight
  useLayoutEffect(() => {
    if (density.current === compactPins) return
    density.current = compactPins
    const nav = navRef.current
    const pins = dropRef.current?.parentElement
    const growing = pins?.parentElement
    if (rail || !nav || !pins || !growing) return
    const observer = new ResizeObserver(() => {
      const active = document.activeElement
      if (active && nav.contains(active) && active.matches(':focus-visible')) sight.current(active)
      if (growing.offsetHeight === pins.offsetHeight) stop()
    })
    // Scrolled away from by hand meanwhile, it is left where they took the list from.
    const unlisten = onOwnScroll(nav, () => stop())
    const stop = () => {
      observer.disconnect()
      unlisten()
    }
    observer.observe(growing)
    return stop
  }, [compactPins, rail])
  // Faded where they scroll, the tiles with the list or the list alone (below).
  useScrollFadeFallback(navRef, pinsTall)
  useScrollFadeFallback(scrollRef, !pinsTall)

  // The row the menu is open on, as its chat's key or its workspace's id, or the app's.
  const menuOn = menuOpen ? (menu?.kind === 'chat' ? menu.chat.id : menu?.kind === 'app' ? menu.app.id : menu?.workspace.id) : undefined
  const menuOnTile = menu?.kind === 'workspace' && menuOn ? workspacePinKey(menuOn) : menuOn
  // A compact tile shows no title, and a finger cannot point at it for one: its menu says it.
  const menuKey = menu?.kind === 'workspace' ? workspacePinKey(menu.workspace.id) : menu?.kind === 'app' ? menu.app.id : undefined
  const menuTile = compactPins && !rail ? pinned.find((tile) => tileKey(tile) === menuKey) : undefined
  const menuTitle = menuTile?.kind === 'workspace' ? menuTile.workspace.title : menuTile?.app.title

  const workspaceItem = ({ id, pinned: _pinned, muted: _muted, ...workspace }: SidebarWorkspace) => (
    <WorkspaceListItem key={id} id={id} {...workspace} selected={id === selectedWorkspaceId} menuOpen={id === menuOn} onSelect={() => onSelectWorkspace(id)} />
  )
  const chatItem = (chat: SidebarChat) => (
    <SidebarChatItem
      key={chat.id}
      {...chat}
      selected={chat.id === selectedChatId}
      menuOpen={chat.id === menuOn}
      onSelect={() => onSelectChat?.(chat)}
      onTogglePinned={swipes ? () => actions?.onPinChat?.(chat, !chat.pinned) : undefined}
    />
  )
  const chatRows = ordered.map(chatItem)

  const railItem = ({ id, pinned: _pinned, muted: _muted, chats: its, ...workspace }: RailWorkspace) => (
    <WorkspaceRailItem
      key={id}
      id={id}
      {...workspace}
      // On an app's page, the app is what is open, as the tiles have it.
      selected={id === selectedWorkspaceId && selectedAppId === undefined}
      menuOpen={id === menuOn}
      onSelect={() => onSelectWorkspace(id)}
      chats={its}
      selectedChatId={selectedChatId}
      onSelectChat={onSelectChat}
    />
  )
  // The pinned first, workspaces and apps in the tiles' order, apart from the rest, as the expanded
  // sidebar has them over its list.
  const onRail = railWorkspacesOf([...pinnedWorkspaces, ...workspaces], ordered)
  const railById = new Map(onRail.map((workspace) => [workspace.id, workspace]))
  const pinnedOnRail = pinned.map((pin) => (pin.kind === 'workspace'
    ? railItem(railById.get(pin.workspace.id)!)
    : <AppRailItem key={pin.app.id} {...pin.app} selected={pin.app.id === selectedAppId} menuOpen={pin.app.id === menuOn} onSelect={() => onSelectApp?.(pin.app.id)} />))
  const restOnRail = onRail.slice(pinnedWorkspaces.length)
  const nothing = empty && pinned.length === 0 && workspaces.length === 0 && chats.length === 0
  const list = rail
    ? (
        <>
          {pinnedOnRail.length > 0 && <RowGroup rows=":is([data-workspace-id], [data-app-id])" rail>{pinnedOnRail}</RowGroup>}
          {pinnedOnRail.length > 0 && restOnRail.length > 0 && <div aria-hidden="true" className="mx-auto my-2 h-px w-4 shrink-0 bg-kumo-line" />}
          {(restOnRail.length > 0 || nothing) && (
            <RowGroup rows="[data-workspace-id]" rail>
              {restOnRail.map(railItem)}
              {nothing && <NewWorkspaceRow rail href={empty.href} current={empty.current} onSelect={empty.onNewWorkspace} />}
            </RowGroup>
          )}
        </>
      )
    : (
        <>
          {(workspaces.length > 0 || (empty && pinned.length === 0 && chats.length === 0)) && (
            <RowGroup rows="[data-workspace-id]" rail={false}>
              {workspaces.map(workspaceItem)}
              {empty && pinned.length === 0 && workspaces.length === 0 && chats.length === 0 && <NewWorkspaceRow href={empty.href} current={empty.current} onSelect={empty.onNewWorkspace} />}
            </RowGroup>
          )}
          {chatRows.length > 0 && <RowGroup rows="[data-chat-key]" rail={false}>{chatRows}</RowGroup>}
        </>
      )

  const nav = (
    <nav
      ref={navRef}
      aria-label="Workspaces and chats"
      onPointerEnter={(event) => event.pointerType !== 'touch' && setPointed(true)}
      onPointerLeave={(event) => {
        setPointed(false)
        // Focus left behind by a row that has gone, or by a menu given back, holds nothing.
        const active = document.activeElement
        if (!active || !event.currentTarget.contains(active) || !active.matches(':focus-visible')) setFocused(false)
      }}
      // Only focus moved with the keyboard holds the order: a click or a menu closing focuses too.
      onFocus={(event) => {
        const byKeyboard = event.target.matches(':focus-visible')
        setFocused(byKeyboard)
        // Given back by what had it meanwhile, as search does once it closes, it may be to what a
        // setting changed there has since moved out of sight, and it is not scrolled to as it is given.
        if (byKeyboard) intoSight(event.target)
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
      onContextMenuCapture={press}
      onTouchStartCapture={press}
      {...pinTrigger}
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col',
        // Held down on a touch screen for its menu, not the browser's own for a link, nor a selection.
        actions && 'select-none [-webkit-touch-callout:none]',
        // The tiles and the list scroll as one, as the list alone does otherwise (below).
        pinsTall && '-mx-1 -my-1 overflow-x-hidden overflow-y-auto overscroll-x-none p-1 [scrollbar-width:none]',
        pinsTall && fades && 'chat-fade sidebar-fade',
      )}
    >
      {/* Stays put over the list, which scrolls under it, unless they are tall. */}
      {!rail && (
        <PinnedWorkspaces
          tiles={pinned}
          selectedKey={selectedAppId ?? (selectedWorkspaceId === undefined ? undefined : workspacePinKey(selectedWorkspaceId))}
          menuOpenKey={menuOnTile}
          onSelect={(tile) => (tile.kind === 'workspace' ? onSelectWorkspace(tile.workspace.id) : onSelectApp?.(tile.app.id))}
          compact={compactPins}
          onReorder={onReorderPinned}
          // The area does not open for what it has already.
          drag={drag?.alreadyPinned ? undefined : drag}
          dragging={drag !== undefined && !drag.result}
          dropRef={dropRef}
        />
      )}
      {/* Scrolled with no scrollbar, expanded or on the rail, with room around it for the rows' focus rings, which scrolling would clip. */}
      <div
        ref={scrollRef}
        className={cn(
          '-mx-1 -my-1 flex flex-col gap-0 p-1',
          pinsTall ? 'flex-none' : 'min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none [scrollbar-width:none]',
          !pinsTall && fades && 'chat-fade sidebar-fade',
        )}
      >
        {list}
        {notice && !rail && <p className="px-3 py-2 text-base text-kumo-subtle">{notice}</p>}
      </div>
    </nav>
  )

  if (!actions) return nav
  return (
    <ContextMenu
      trigger={nav}
      aria-label={menu?.kind === 'chat' ? `${menu.chat.title}, options` : menu?.kind === 'app' ? 'Gadget options' : 'Workspace options'}
      open={menuOpen}
      onOpenChange={(open) => {
        // Only over a row: elsewhere in the list there is nothing for it to be of.
        if (open && !pressed.current) return
        if (open) setMenu(pressed.current)
        setMenuOpen(open)
      }}
    >
      {menuTitle !== undefined && <DropdownMenu.Label><span className="block wrap-anywhere">{menuTitle}</span></DropdownMenu.Label>}
      {menu?.kind === 'chat' && actions && <ChatMenuItems chat={menu.chat} actions={actions} />}
      {menu?.kind === 'workspace' && <WorkspaceMenuItems workspace={menu.workspace} actions={actions} />}
      {menu?.kind === 'app' && <AppMenuItems app={menu.app} actions={actions} />}
    </ContextMenu>
  )
}
