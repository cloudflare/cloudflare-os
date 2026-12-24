import { useLayoutEffect, useRef, useState, type SyntheticEvent } from 'react'
import { ArrowRight01Icon, PencilEdit02Icon, PlusSignIcon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { LinkButton, Tooltip, useScrollFadeFallback } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import { FOCUS_RING } from '@/components/focusRing'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import { ShimmerText } from '@/components/ShimmerText'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { LiveAgentRun } from '@/hooks/useSimulatedAgentRuns'
import { appOfPinKey, workspaceOfPinKey, workspacePinKey } from '@/prefs/pinKeys'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { AppPinIcon } from './AppPinIcon'
import { AppRailItem } from './AppRailItem'
import { ChatsPausedMark } from './ChatsPausedMark'
import { PinDragScope, usePinDrag, usePinTrigger, usePinZone, type PinSource } from './pinDrag'
import { PinnedWorkspaces, placeAmongTiles, tileIconIn, tileKey, type PinnedApp } from './PinnedWorkspaces'
import { SidebarChatItem, type SidebarChat } from './SidebarChatItem'
import { AppMenuItems, ChatMenuItems, WorkspaceMenuItems, type MenuApp, type MenuWorkspace, type SidebarActions } from './SidebarMenus'
import { UnreadDot } from './UnreadDot'
import { WorkspaceRailItem } from './WorkspaceRailItem'
import type { SidebarPin } from './WorkspaceNav'

/** An app/gadget inside a workspace folder, optionally carrying live agent runs. */
export type FolderApp = PinnedApp & {
  waiting?: number
  activeRuns?: LiveAgentRun[]
}

/** One workspace rendered as a collapsible folder in the sidebar, with its apps and chats. */
export type WorkspaceFolder = {
  id: string
  title: string
  workspaceLabel: string
  workspaceLook?: WorkspaceLook
  unread?: boolean
  muted?: boolean
  pinned?: boolean
  chatsPaused?: boolean
  href?: string
  expanded: boolean
  /** Apps/gadgets belonging to this workspace, visually distinct from its chats. */
  apps?: FolderApp[]
  chats?: SidebarChat[]
  chatsLoading?: boolean
  chatsError?: string
}

export type WorkspaceFolderListProps = {
  /** Pinned workspaces and apps shown as draggable tiles above the workspace folders. */
  pinned?: SidebarPin[]
  onReorderPinned?: (keys: string[]) => void
  folders: WorkspaceFolder[]
  /** Prominent New chat action at the top of the sidebar. */
  newChat?: { current?: boolean; onNewChat: () => void }
  selectedWorkspaceId?: string
  selectedChatId?: string
  selectedAppId?: string
  onToggleFolder: (id: string) => void
  onOpenWorkspace: (id: string) => void
  onSelectChat: (chat: SidebarChat) => void
  onSelectApp?: (appId: string) => void
  onNewChat?: (workspaceId: string) => void
  onNewWorkspace?: () => void
  actions?: SidebarActions
  notice?: string
  rail?: boolean
  fades?: boolean
}

type MenuTarget =
  | { kind: 'chat'; chat: SidebarChat }
  | { kind: 'workspace'; workspace: MenuWorkspace }
  | { kind: 'app'; app: MenuApp }

const SIDEBAR_ZONE = 'sidebar'

/**
 * Collapsible workspace folders in the sidebar with full drag-to-pin and reorderable `PinnedWorkspaces` tiles:
 * - Top: pinned workspaces & apps (`PinnedWorkspaces`), draggable to reorder or unpin
 * - Folders: solid colored `WorkspaceIcon` + expand chevron, containing framed app rows + `SidebarChatItem` rows
 */
export const WorkspaceFolderList = (props: WorkspaceFolderListProps) => (
  <PinDragScope>
    <WorkspaceFolderListInner {...props} />
  </PinDragScope>
)

const WorkspaceFolderListInner = ({
  pinned = [],
  onReorderPinned,
  folders,
  newChat,
  selectedWorkspaceId,
  selectedChatId,
  selectedAppId,
  onToggleFolder,
  onOpenWorkspace,
  onSelectChat,
  onSelectApp,
  onNewChat,
  onNewWorkspace,
  actions,
  notice,
  rail = false,
  fades = false,
}: WorkspaceFolderListProps) => {
  const navRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const dropRef = useRef<HTMLDivElement>(null)

  const [menuOpen, setMenuOpen] = useState(false)
  const [menu, setMenu] = useState<MenuTarget>()
  const pressed = useRef<MenuTarget>(undefined)

  const pinnedWorkspaces = pinned.flatMap((pin) => (pin.kind === 'workspace' ? [pin.workspace] : []))
  const pinnedApps = pinned.flatMap((pin) => (pin.kind === 'app' ? [pin.app] : []))
  const tileKeys = pinned.map(tileKey)

  const chatsById = new Map<string, SidebarChat>()
  const appsById = new Map<string, FolderApp>()
  for (const app of pinnedApps) appsById.set(app.id, app)
  for (const folder of folders) {
    for (const app of folder.apps ?? []) appsById.set(app.id, app)
    for (const chat of folder.chats ?? []) chatsById.set(chat.id, chat)
  }

  const targetOf = (element: EventTarget | null): MenuTarget | undefined => {
    if (!(element instanceof Element)) return undefined
    const chatId = element.closest('[data-chat-key]')?.getAttribute('data-chat-key')
    const chat = chatId ? chatsById.get(chatId) : undefined
    if (chat) return { kind: 'chat', chat }
    const appId = element.closest('[data-app-id]')?.getAttribute('data-app-id')
    const app = appId ? appsById.get(appId) : undefined
    if (app) return { kind: 'app', app }
    const workspaceId = element.closest('[data-workspace-id]')?.getAttribute('data-workspace-id')
    if (!workspaceId) return undefined
    const listed = pinnedWorkspaces.find(({ id }) => id === workspaceId)
    const folder = folders.find(({ id }) => id === workspaceId)
    const found = listed ?? folder
    if (!found) return undefined
    return {
      kind: 'workspace',
      workspace: { id: found.id, pinned: found.pinned, muted: found.muted, unread: found.unread, href: found.href },
    }
  }

  const press = (event: SyntheticEvent) => {
    pressed.current = targetOf(event.target)
  }

  const pinSourceOf = (element: Element): PinSource | undefined => {
    if (rail) return undefined
    const from = element.closest('[data-pin-key], [data-app-id], [data-workspace-id]')?.querySelector('[data-pin-icon]')
    const key = element.closest('[data-pin-drop] [data-pin-key]')?.getAttribute('data-pin-key')
    const tile = key ? pinned.find((pin) => tileKey(pin) === key) : undefined
    if (tile?.kind === 'app') {
      return actions?.onPinApp && {
        key: tileKey(tile),
        ghost: <AppPinIcon icon={tile.app.icon} look={tile.app.look} />,
        pinned: true,
        sourceZone: SIDEBAR_ZONE,
        from,
        app: tile.app,
      }
    }
    if (tile?.kind === 'workspace') {
      return actions?.onPinWorkspace && {
        key: tileKey(tile),
        ghost: <WorkspaceIcon label={tile.workspace.workspaceLabel} {...tile.workspace.workspaceLook} large />,
        pinned: true,
        sourceZone: SIDEBAR_ZONE,
        from,
      }
    }
    const appId = element.closest('[data-app-id]')?.getAttribute('data-app-id')
    const folderApp = appId ? appsById.get(appId) : undefined
    if (folderApp && actions?.onPinApp) {
      return {
        key: folderApp.id,
        ghost: <AppPinIcon icon={folderApp.icon} look={folderApp.look} />,
        from,
        app: folderApp,
      }
    }
    if (!actions?.onPinWorkspace) return undefined
    const workspaceId = element.closest('[data-workspace-id]')?.getAttribute('data-workspace-id')
    const folder = workspaceId ? folders.find(({ id }) => id === workspaceId) : undefined
    if (!folder) return undefined
    return {
      key: workspacePinKey(folder.id),
      ghost: <WorkspaceIcon label={folder.workspaceLabel} {...folder.workspaceLook} large />,
      from,
    }
  }

  const pinTrigger = usePinTrigger(pinSourceOf)
  usePinZone({
    id: SIDEBAR_ZONE,
    has: (key) => tileKeys.includes(key),
    place: (_, x, y) => {
      const seen = navRef.current?.getBoundingClientRect()
      const hidden = seen !== undefined && (x < seen.left || x > seen.right || y < seen.top || y > seen.bottom)
      const at = hidden ? undefined : placeAmongTiles(dropRef.current, x, y)
      return rail || at === undefined ? { over: false, at: 0 } : { over: true, at }
    },
    drop: (source, at) => {
      if (source.sourceZone === SIDEBAR_ZONE) {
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
  const sidebarDrag = drag && (drag.sourceZone === SIDEBAR_ZONE || drag.landedZone === SIDEBAR_ZONE || (!tileKeys.includes(drag.key) && !drag.result))
    ? { ...drag, over: drag.overZone === SIDEBAR_ZONE, pinned: drag.sourceZone === SIDEBAR_ZONE }
    : undefined

  const [pinsTall, setPinsTall] = useState(false)
  useLayoutEffect(() => {
    const area = dropRef.current
    const nav = navRef.current
    if (rail || !area || !nav) return
    const measure = () => setPinsTall(area.offsetHeight > nav.clientHeight / 2)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    observer.observe(nav)
    return () => observer.disconnect()
  }, [rail])
  useScrollFadeFallback(navRef, pinsTall)
  useScrollFadeFallback(scrollRef, !pinsTall && fades)

  const menuOn = menuOpen
    ? (menu?.kind === 'chat' ? menu.chat.id : menu?.kind === 'app' ? menu.app.id : menu?.workspace.id)
    : undefined
  const menuOnTile = menu?.kind === 'workspace' && menuOn ? workspacePinKey(menuOn) : menuOn

  const selectedTileKey = selectedAppId ?? (selectedWorkspaceId ? workspacePinKey(selectedWorkspaceId) : undefined)
  const pinnedArea = !rail && (
    <PinnedWorkspaces
      tiles={pinned}
      selectedKey={selectedTileKey}
      menuOpenKey={menuOnTile}
      onSelect={(tile) => (tile.kind === 'workspace' ? onOpenWorkspace(tile.workspace.id) : onSelectApp?.(tile.app.id))}
      onReorder={onReorderPinned}
      drag={sidebarDrag}
      dropRef={dropRef}
    />
  )

  const folderItems = (
    <>
      {newChat && (
        <button
          type="button"
          aria-current={newChat.current ? 'page' : undefined}
          onClick={newChat.onNewChat}
          className={cn(
            'flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm font-medium text-kumo-default transition-colors hover:bg-kumo-fill aria-[current=page]:bg-kumo-fill',
            FOCUS_RING,
          )}
        >
          <PencilEdit02Icon aria-hidden="true" className="size-4 shrink-0 text-kumo-subtle" />
          <span className="truncate">New chat</span>
        </button>
      )}

      <div className="mt-3 mb-1 flex items-center justify-between px-3">
        <span className="text-xs font-medium text-kumo-subtle">Workspaces</span>
        {onNewWorkspace && (
          <Tooltip content="New workspace" side="right">
            <button
              type="button"
              aria-label="New workspace"
              onClick={onNewWorkspace}
              className={cn(
                'grid size-5 cursor-pointer place-items-center rounded-md text-kumo-subtle transition-colors hover:bg-kumo-fill hover:text-kumo-default',
                FOCUS_RING,
              )}
            >
              <PlusSignIcon weight="bold" aria-hidden="true" className="size-3.5" />
            </button>
          </Tooltip>
        )}
      </div>

      {folders.map((folder) => {
        const apps = folder.apps ?? []
        const chats = folder.chats ?? []
        const folderSelected = folder.id === selectedWorkspaceId && selectedChatId === undefined && selectedAppId === undefined
        return (
          <div key={folder.id} className="flex flex-col">
            <div
              data-workspace-id={folder.id}
              data-menu-open={folder.id === menuOn || undefined}
              className={cn(
                'group/folder relative flex items-center rounded-xl transition-colors hover:bg-kumo-fill data-menu-open:bg-kumo-fill',
                folderSelected && 'bg-kumo-fill',
              )}
            >
              <button
                type="button"
                aria-expanded={folder.expanded}
                onClick={() => onToggleFolder(folder.id)}
                className={cn(
                  'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-xl py-2 pr-2 pl-2 text-left text-sm font-medium text-kumo-default',
                  FOCUS_RING,
                )}
              >
                <ArrowRight01Icon
                  weight="bold"
                  aria-hidden="true"
                  className={cn(
                    'size-3 shrink-0 text-kumo-subtle transition-transform duration-200 ease-out motion-reduce:transition-none',
                    folder.expanded && 'rotate-90',
                  )}
                />
                <span data-pin-icon className="flex shrink-0">
                  <WorkspaceIcon label={folder.workspaceLabel} {...folder.workspaceLook} small />
                </span>
                <span className="min-w-0 flex-1 truncate">{folder.title}</span>
                {folder.chatsPaused && <ChatsPausedMark />}
                {folder.unread && !folder.muted && (
                  <span className="flex shrink-0 group-hover/folder:hidden group-focus-within/folder:hidden">
                    <UnreadDot />
                  </span>
                )}
              </button>
              {onNewChat && (
                <Tooltip content={`New chat in ${folder.title}`} side="right">
                  <button
                    type="button"
                    aria-label={`New chat in ${folder.title}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      onNewChat(folder.id)
                    }}
                    className={cn(
                      'mr-1.5 grid size-6 shrink-0 cursor-pointer place-items-center rounded-lg text-kumo-subtle opacity-0 transition-opacity hover:bg-kumo-tint hover:text-kumo-default group-hover/folder:opacity-100 group-focus-within/folder:opacity-100 focus-visible:opacity-100',
                      FOCUS_RING,
                    )}
                  >
                    <PlusSignIcon weight="bold" aria-hidden="true" className="size-3.5" />
                  </button>
                </Tooltip>
              )}
            </div>

            <div
              className={cn(
                'grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none',
                folder.expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
              )}
            >
              <div className="overflow-hidden">
                {folder.expanded && (
                  <div className="mt-0.5 mb-1.5 ml-[1.125rem] flex flex-col gap-0.5 border-l border-kumo-line pl-2">
                    {apps.length > 0 && (
                      <div className="flex flex-col gap-0.5">
                        {apps.map((app) => {
                          const activeRuns = app.activeRuns ?? []
                          const hasWaiting = activeRuns.some((run) => run.status === 'waiting')
                          const hasWorking = activeRuns.some((run) => run.status === 'working')
                          return (
                            <LinkButton
                              key={app.id}
                              href={app.href}
                              data-app-id={app.id}
                              data-menu-open={app.id === menuOn || undefined}
                              aria-current={app.id === selectedAppId ? 'page' : undefined}
                              onClick={() => onSelectApp?.(app.id)}
                              className={cn(
                                'flex min-w-0 items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-sm font-medium text-kumo-default transition-colors hover:bg-kumo-fill aria-[current=page]:bg-kumo-fill data-menu-open:bg-kumo-fill',
                                FOCUS_RING,
                              )}
                            >
                              <span data-pin-icon className="relative grid size-6 shrink-0 place-items-center rounded-[7px] bg-kumo-base ring-1 ring-kumo-line">
                                <GadgetIcon {...gadgetLookOf(app.look, app.icon)} className="size-3.5" />
                              </span>
                              <span className="min-w-0 flex-1 truncate">{app.title}</span>
                              {(hasWorking || hasWaiting || (app.waiting ?? 0) > 0) && (
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    'size-2 shrink-0 rounded-full',
                                    hasWaiting || (app.waiting ?? 0) > 0 ? 'bg-kumo-warning' : 'bg-kumo-brand',
                                  )}
                                />
                              )}
                            </LinkButton>
                          )
                        })}
                      </div>
                    )}

                    {apps.length > 0 && (folder.chatsLoading || chats.length > 0) && (
                      <div aria-hidden="true" className="mx-2.5 my-1 h-px bg-kumo-line/60" />
                    )}

                    {folder.chatsLoading
                      ? <ShimmerText className="px-3 py-1.5 text-xs text-kumo-subtle">Loading…</ShimmerText>
                      : folder.chatsError
                        ? <p className="px-3 py-1.5 text-xs text-kumo-subtle">{folder.chatsError}</p>
                        : chats.length === 0
                          ? apps.length === 0 && (
                              <p className="px-3 py-1.5 text-xs text-kumo-subtle">No chats yet</p>
                            )
                          : chats.map((chat) => (
                              <SidebarChatItem
                                key={chat.id}
                                {...chat}
                                hideWorkspace
                                selected={chat.id === selectedChatId}
                                menuOpen={chat.id === menuOn}
                                onSelect={() => onSelectChat(chat)}
                                onTogglePinned={actions?.onPinChat ? () => actions.onPinChat?.(chat, !chat.pinned) : undefined}
                              />
                            ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )
      })}

      {notice && <p className="px-3 py-2 text-sm text-kumo-subtle">{notice}</p>}
    </>
  )

  const nav = (
    <nav
      ref={navRef}
      aria-label="Workspaces, apps, and chats"
      onContextMenuCapture={press}
      onTouchStartCapture={press}
      {...pinTrigger}
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col',
        actions && 'select-none [-webkit-touch-callout:none]',
        pinsTall && 'chat-fade sidebar-fade -mx-1 overflow-x-hidden overflow-y-auto overscroll-x-none px-1 [scrollbar-width:none]',
      )}
    >
      {rail
        ? (
            <div
              ref={scrollRef}
              className={cn(
                '-mx-1 -my-1 flex min-h-0 flex-1 flex-col items-center gap-0.5 overflow-x-hidden overflow-y-auto overscroll-x-none p-1 [scrollbar-width:none]',
                fades && 'chat-fade sidebar-fade',
              )}
            >
              {pinned.map((pin) =>
                pin.kind === 'app'
                  ? (
                      <AppRailItem
                        key={pin.app.id}
                        {...pin.app}
                        selected={pin.app.id === selectedAppId}
                        menuOpen={pin.app.id === menuOn}
                        onSelect={() => onSelectApp?.(pin.app.id)}
                      />
                    )
                  : (
                      <WorkspaceRailItem
                        key={pin.workspace.id}
                        id={pin.workspace.id}
                        title={pin.workspace.title}
                        workspaceLabel={pin.workspace.workspaceLabel}
                        workspaceLook={pin.workspace.workspaceLook}
                        unread={pin.workspace.unread && !pin.workspace.muted}
                        chatsPaused={pin.workspace.chatsPaused}
                        href={pin.workspace.href}
                        selected={pin.workspace.id === selectedWorkspaceId}
                        menuOpen={pin.workspace.id === menuOn}
                        onSelect={() => onOpenWorkspace(pin.workspace.id)}
                      />
                    ))}
              {pinned.length > 0 && folders.some(({ pinned: isPinned }) => !isPinned) && (
                <span aria-hidden="true" className="my-2 h-px w-4 shrink-0 bg-kumo-line" />
              )}
              {folders
                .filter(({ pinned: isPinned }) => !isPinned)
                .map((folder) => (
                  <WorkspaceRailItem
                    key={folder.id}
                    id={folder.id}
                    title={folder.title}
                    workspaceLabel={folder.workspaceLabel}
                    workspaceLook={folder.workspaceLook}
                    unread={folder.unread && !folder.muted}
                    chatsPaused={folder.chatsPaused}
                    href={folder.href}
                    selected={folder.id === selectedWorkspaceId}
                    menuOpen={folder.id === menuOn}
                    onSelect={() => onOpenWorkspace(folder.id)}
                    chats={folder.chats}
                    selectedChatId={selectedChatId}
                    onSelectChat={onSelectChat}
                  />
                ))}
            </div>
          )
        : pinsTall
          ? (
              <>
                {pinnedArea}
                <div className="flex flex-col gap-0.5">{folderItems}</div>
              </>
            )
          : (
              <>
                {pinnedArea}
                <div
                  ref={scrollRef}
                  className={cn(
                    '-mx-1 -my-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-x-none p-1 [scrollbar-width:none]',
                    fades && 'chat-fade sidebar-fade',
                  )}
                >
                  {folderItems}
                </div>
              </>
            )}
    </nav>
  )

  if (!actions) return nav
  return (
    <ContextMenu
      trigger={nav}
      aria-label={menu?.kind === 'chat' ? `${menu.chat.title}, options` : menu?.kind === 'app' ? `${menu.app.title}, options` : 'Workspace options'}
      open={menuOpen}
      onOpenChange={(open) => {
        if (open && !pressed.current) return
        if (open) setMenu(pressed.current)
        setMenuOpen(open)
      }}
    >
      {menu?.kind === 'chat' && <ChatMenuItems chat={menu.chat} actions={actions} />}
      {menu?.kind === 'app' && <AppMenuItems app={menu.app} actions={actions} />}
      {menu?.kind === 'workspace' && <WorkspaceMenuItems workspace={menu.workspace} actions={actions} />}
    </ContextMenu>
  )
}
