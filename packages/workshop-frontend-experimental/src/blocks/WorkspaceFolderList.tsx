import { useRef, useState, type SyntheticEvent } from 'react'
import { ArrowRight01Icon, CheckmarkCircle02Icon, PencilEdit02Icon, PlusSignIcon, StopIcon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { LinkButton, Tooltip, useScrollFadeFallback } from '@gadgets/ui'
import { ContextMenu } from '@/components/ContextMenu'
import { FOCUS_RING } from '@/components/focusRing'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import { ShimmerText } from '@/components/ShimmerText'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import type { LiveAgentRun } from '@/hooks/useSimulatedAgentRuns'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { ChatsPausedMark } from './ChatsPausedMark'
import type { PinnedApp } from './PinnedWorkspaces'
import { SidebarChatItem, type SidebarChat } from './SidebarChatItem'
import { ChatMenuItems, WorkspaceMenuItems, type MenuWorkspace, type SidebarActions } from './SidebarMenus'
import { TypingDots } from './TypingDots'
import { UnreadDot } from './UnreadDot'
import { WorkspaceRailItem } from './WorkspaceRailItem'

/** An app/gadget inside a workspace folder, optionally carrying live agent runs. */
export type FolderApp = PinnedApp & {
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
  onStopAgentRun?: (id: string) => void
  onApproveAgentRun?: (id: string) => void
  onNewChat?: (workspaceId: string) => void
  onNewWorkspace?: () => void
  actions?: SidebarActions
  notice?: string
  rail?: boolean
  fades?: boolean
}

type MenuTarget = { kind: 'chat'; chat: SidebarChat } | { kind: 'workspace'; workspace: MenuWorkspace }

/**
 * Collapsible workspace folders in the sidebar:
 * - Workspaces: solid colored `WorkspaceIcon` + medium title + expand chevron
 * - Apps (Gadgets): framed icon medallion (`AppPinIcon`) inside a quiet tinted app tray
 * - Chats: unframed conversation rows (`BubbleChatIcon`) along the folder's vertical guide
 */
export const WorkspaceFolderList = ({
  folders,
  newChat,
  selectedWorkspaceId,
  selectedChatId,
  selectedAppId,
  onToggleFolder,
  onOpenWorkspace,
  onSelectChat,
  onSelectApp,
  onStopAgentRun,
  onApproveAgentRun,
  onNewChat,
  onNewWorkspace,
  actions,
  notice,
  rail = false,
  fades = false,
}: WorkspaceFolderListProps) => {
  const scrollRef = useRef<HTMLDivElement>(null)
  useScrollFadeFallback(scrollRef, fades)

  const [menuOpen, setMenuOpen] = useState(false)
  const [menu, setMenu] = useState<MenuTarget>()
  const pressed = useRef<MenuTarget>(undefined)

  const chatsById = new Map<string, SidebarChat>()
  for (const folder of folders) {
    for (const chat of folder.chats ?? []) chatsById.set(chat.id, chat)
  }

  const targetOf = (element: EventTarget | null): MenuTarget | undefined => {
    if (!(element instanceof Element)) return undefined
    const chatId = element.closest('[data-chat-key]')?.getAttribute('data-chat-key')
    const chat = chatId ? chatsById.get(chatId) : undefined
    if (chat) return { kind: 'chat', chat }
    const workspaceId = element.closest('[data-workspace-id]')?.getAttribute('data-workspace-id')
    if (!workspaceId) return undefined
    const folder = folders.find(({ id }) => id === workspaceId)
    if (!folder) return undefined
    return {
      kind: 'workspace',
      workspace: { id: folder.id, pinned: folder.pinned, muted: folder.muted, unread: folder.unread, href: folder.href },
    }
  }

  const press = (event: SyntheticEvent) => {
    pressed.current = targetOf(event.target)
  }

  const menuOn = menuOpen ? (menu?.kind === 'chat' ? menu.chat.id : menu?.workspace.id) : undefined

  const nav = (
    <nav
      aria-label="Workspaces, apps, and chats"
      onContextMenuCapture={press}
      onTouchStartCapture={press}
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col',
        actions && 'select-none [-webkit-touch-callout:none]',
      )}
    >
      <div
        ref={scrollRef}
        className={cn(
          '-mx-1 -my-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-x-none p-1 [scrollbar-width:none]',
          fades && 'chat-fade sidebar-fade',
        )}
      >
        {rail
          ? (
              <div className="flex flex-col items-center gap-0.5">
                {folders.map((folder) => (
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
          : (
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
                          <span className="flex shrink-0">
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
                                    const workingCount = activeRuns.filter((run) => run.status === 'working').length
                                    const waitingCount = activeRuns.filter((run) => run.status === 'waiting').length
                                    return (
                                      <div key={app.id} className="flex flex-col">
                                        <LinkButton
                                          href={app.href}
                                          aria-current={app.id === selectedAppId ? 'page' : undefined}
                                          onClick={() => onSelectApp?.(app.id)}
                                          className={cn(
                                            'flex min-w-0 items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-sm font-medium text-kumo-default transition-colors hover:bg-kumo-fill aria-[current=page]:bg-kumo-fill',
                                            FOCUS_RING,
                                          )}
                                        >
                                          <span className="relative grid size-6 shrink-0 place-items-center rounded-[7px] bg-kumo-base ring-1 ring-kumo-line">
                                            <GadgetIcon {...gadgetLookOf(app.look, app.icon)} className="size-3.5" />
                                            {((app.waiting ?? 0) > 0 || waitingCount > 0) && (
                                              <span
                                                aria-hidden="true"
                                                className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-kumo-warning ring-2 ring-kumo-base"
                                              />
                                            )}
                                          </span>
                                          <span className="min-w-0 flex-1 truncate">{app.title}</span>
                                          {workingCount > 0 && (
                                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-kumo-base px-1.5 py-0.5 text-[11px] font-medium text-kumo-subtle ring-1 ring-kumo-line tabular-nums">
                                              <TypingDots className="text-kumo-subtle" />
                                              {activeRuns.length}
                                            </span>
                                          )}
                                          {workingCount === 0 && waitingCount > 0 && (
                                            <span className="inline-flex shrink-0 items-center rounded-full bg-kumo-warning-tint px-1.5 py-0.5 text-[11px] font-medium text-kumo-default tabular-nums">
                                              {waitingCount}
                                            </span>
                                          )}
                                        </LinkButton>
                                        {activeRuns.length > 0 && (
                                          <div className="mb-0.5 ml-5 flex flex-col gap-0.5 pl-2">
                                            {activeRuns.map((run) => (
                                              <div
                                                key={run.id}
                                                className="group/aprun flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs transition-colors hover:bg-kumo-fill/70"
                                              >
                                                <span
                                                  aria-hidden="true"
                                                  className={cn(
                                                    'size-1.5 shrink-0 rounded-full',
                                                    run.status === 'waiting' ? 'bg-kumo-warning' : 'bg-kumo-brand',
                                                  )}
                                                />
                                                {run.status === 'working'
                                                  ? <ShimmerText className="min-w-0 flex-1 truncate text-kumo-subtle">{run.agentName}</ShimmerText>
                                                  : <span className="min-w-0 flex-1 truncate font-medium text-kumo-default">{run.agentName}</span>}
                                                {run.status === 'waiting' && onApproveAgentRun && (
                                                  <button
                                                    type="button"
                                                    onClick={() => onApproveAgentRun(run.id)}
                                                    className={cn(
                                                      'inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-full bg-kumo-warning-tint px-1.5 py-0.5 text-[10px] font-medium text-kumo-default hover:bg-kumo-warning/30',
                                                      FOCUS_RING,
                                                    )}
                                                  >
                                                    <CheckmarkCircle02Icon aria-hidden="true" className="size-2.5" />
                                                    Approve
                                                  </button>
                                                )}
                                                {run.status === 'working' && onStopAgentRun && (
                                                  <button
                                                    type="button"
                                                    aria-label={`Stop ${run.agentName}`}
                                                    onClick={() => onStopAgentRun(run.id)}
                                                    className={cn(
                                                      'grid size-5 shrink-0 cursor-pointer place-items-center rounded-full text-kumo-subtle opacity-0 transition-opacity hover:bg-kumo-tint hover:text-kumo-default group-hover/aprun:opacity-100 focus-visible:opacity-100',
                                                      FOCUS_RING,
                                                    )}
                                                  >
                                                    <StopIcon aria-hidden="true" className="size-2.5" />
                                                  </button>
                                                )}
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                      </div>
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
            )}
      </div>
    </nav>
  )

  if (!actions) return nav
  return (
    <ContextMenu
      trigger={nav}
      aria-label={menu?.kind === 'chat' ? `${menu.chat.title}, options` : 'Workspace options'}
      open={menuOpen}
      onOpenChange={(open) => {
        if (open && !pressed.current) return
        if (open) setMenu(pressed.current)
        setMenuOpen(open)
      }}
    >
      {menu?.kind === 'chat' && <ChatMenuItems chat={menu.chat} actions={actions} />}
      {menu?.kind === 'workspace' && <WorkspaceMenuItems workspace={menu.workspace} actions={actions} />}
    </ContextMenu>
  )
}
