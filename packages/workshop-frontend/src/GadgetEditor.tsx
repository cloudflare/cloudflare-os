import { useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore, type ComponentProps, type PointerEvent as ReactPointerEvent } from 'react'
import { useParams, useNavigate, useSearch, Link } from '@tanstack/react-router'
import { DropdownMenu, useKumoToastManager } from '@cloudflare/kumo'
import {
  ShareNetwork,
  Pencil,
  Check,
  X,
  Hexagon,
  Blueprint,
  Trash,
  ArrowsOutSimple,
  DotsThree,
  GitBranch,
  Pulse,
  UserPlus,
  FileText,
  type Icon,
} from '@phosphor-icons/react'
import { RpcStub, RpcTarget } from 'capnweb'
import { useAuthenticatedApi } from './AuthContext'
import { useConnectionLost, useRpcStub } from './RpcContext'
import UserMenu from './components/UserMenu'
import SiteLogo from './components/SiteLogo'

import {
  GadgetClient,
  GadgetSnapshotClient,
  AiChatAuthorInfo,
  ConsoleLogSubscriber,
  ConsoleLogEvent,
  WorkpieceId,
  WorkpieceSummary,
  GadgetSummary,
  WorktreeSummary,
  BlueprintOutput,
  WorkpiecesSubscriber,
  NotificationMute,
  AiChatMetadata,
  SNAPSHOT_SHARING_ERROR_CODES,
  getSnapshotSharingErrorCode,
} from '@gadgets/workshop-shared/api'
import ObserverConfigModal from './ObserverConfigModal'
import WorkpieceCodeInterface from './features/code/WorkpieceCodeInterface'
import {
  closedWorkspaceView,
  getStoredWorkspaceView,
  openedWorkspaceView,
  persistWorkspaceView,
  selectWorkpiece,
  type WorkspaceView,
} from './features/workspace-pane/workspaceView'
import type { ChatContentReader } from './features/code/otClient'
import GadgetUI from './GadgetUI'
import GadgetUseView from './GadgetUseView'
import Connections from './Connections'
import Activity, { type ActivityView } from './Activity'
import type { ChatWithChanges } from './features/approvals/chatsWithChanges'
import { useAutoApprovalChannel } from './features/approvals/autoApprovalChannel'
import { CountBadge } from './components/CountBadge'
import ActivityNotifications from './ActivityNotifications'
import WorkpiecePicker, {
  WORKPIECE_RAIL_COLLAPSED_WIDTH,
  WORKPIECE_RAIL_EXPANDED_WIDTH,
} from './WorkpiecePicker'
import ChatInterface, {
  type ActiveFileTarget,
  type ChatCodeChanges,
  type ChatLiveChangeRows,
  type ChatLiveEditPreviews,
} from './ChatInterface'
import { formatOf } from './components/format/formats'
import { FormatGlyph } from './components/format/FormatVisuals'
import ShareModal from './ShareModal'
import { DeleteGadgetDialog } from './features/gadget-deletion/DeleteGadgetDialog'
import { GadgetContextMenu } from './features/gadget-deletion/GadgetContextMenu'
import { GadgetPresence } from './components/GadgetPresence'
import BlueprintModal from './BlueprintModal'
import { UpdateFromBlueprintDialog } from './features/blueprint-updates/UpdateFromBlueprintDialog'
import { useBlueprintUpdateAvailable } from './features/blueprint-updates/useBlueprintUpdateAvailable'
import { reportVisibleChat } from './features/notifications/visibleChat'
import { WorkspaceNotificationsMenu } from './features/notifications/WorkspaceNotificationsMenu'
import { ReportFeedbackItem } from './features/feedback-reports/ReportFeedbackItem'
import type { ReportFeedbackContext } from './features/feedback-reports/ReportFeedbackHost'
import { reportWorkspaceAccess } from './features/feedback-reports/reportWorkspaceAccess'
import { logRpcFailure } from './rpcErrors'
import TopBarNotice from './TopBarNotice'
import { ExpiredGatekeepersButton } from './components/ExpiredAccountsProvider'
import { WorkspaceStorageBanner } from './features/workspace-storage/WorkspaceStorageBanner'
import { WorkspaceStorageIndicator } from './features/workspace-storage/WorkspaceStorageIndicator'
import { WorkshopButton, WorkshopIconButton, WorkshopInput } from './components/WorkshopControls'
import { useActionEntries, useActions } from './useActions'
import { ConnectionPreviewPane } from './features/connection-preview/ConnectionPreviewPane'
import {
  itemFocusOf, previewAt, previewKey, previewOffers, type ChatConnectionPreview, type ConnectionPreview,
} from './features/connection-preview/connectionPreview'
import { useChatConnectionPreviews } from './features/connection-preview/useChatConnectionPreviews'
import { useDiscardedConnectionPreview } from './features/connection-preview/useDiscardedConnectionPreview'
import { usePendingConnectionPreviews } from './features/connection-preview/usePendingConnectionPreviews'
import { loadGatekeeperVendors } from './useGatekeeperVendors'
import { usePreviewFocus } from './features/connection-preview/usePreviewFocus'
import DeleteConfirmationDialog from './components/DeleteConfirmationDialog'
import ReconnectingChip from './components/ReconnectingChip'
import WorkspaceOpenErrorPage from './components/WorkspaceOpenErrorPage'
import { observerOpenFailureMessage, useWorkspaceOpen } from './useWorkspaceOpen'
import { reportIssue } from './errorReporting'
import GadgetExportMenu from './GadgetExportMenu'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from './components/menuStyles'
import { isImeComposing } from './keyboardEvent'
import type { TitledFocus } from './features/gadget-focus/paneFocus'
import { useFocusUrl, withWorkpiece } from './features/gadget-focus/useFocusUrl'
import { usePaneFocus } from './features/gadget-focus/usePaneFocus'
import { ChatTokenIndex } from './features/chat/agents/chatTokenIndex'
import { FullscreenExitHint } from './components/FullscreenExitHint'

const NO_GADGETS: ReadonlySet<WorkpieceId> = new Set()

// ─── console log subscriber ───────────────────────────────────────────────────

type BufferedLogEntry = ConsoleLogEvent & { source: 'server' | 'client' }

class ConsoleLogSubscriberImpl extends RpcTarget implements ConsoleLogSubscriber {
  selectedChatIdRef: { current: number | null } = { current: null }
  logBufferRef: { current: BufferedLogEntry[] } = { current: [] }
  onBufferUpdated: () => void = () => {}

  async event(chatId: number | null, logs: ConsoleLogEvent[]) {
    for (const log of logs) {
      const method = (console as any)[log.level] ?? console.log
      method('server:', ...log.message)
    }
    // If the logs are not associated with any chat, deliver to the current chat. If they are
    // associated with a chat, this implies that the logs come from a version of the gadget that
    // has proposed changes from that chat; only deliver if it matches the current chat.
    if (chatId === null || chatId === this.selectedChatIdRef.current) {
      this.logBufferRef.current.push(...logs.map(l => ({ ...l, source: 'server' as const })))
      this.onBufferUpdated()
    }
  }
}

// ─── workpieces subscriber ────────────────────────────────────────────────────

// Receives the workspace's workpiece list (see Overseer.subscribeToWorkpieces()). Entries
// received before ready() are buffered so a (re)subscription replaces the list atomically instead
// of flashing a partially-populated one.
class WorkpiecesSubscriberImpl extends RpcTarget implements WorkpiecesSubscriber {
  private buffer: Map<WorkpieceId, WorkpieceSummary> | null = new Map()
  private cancelled = false

  constructor(
    private onUpdate: (
      update: (prev: Map<WorkpieceId, WorkpieceSummary>) => Map<WorkpieceId, WorkpieceSummary>,
    ) => void,
    private onReady: (initial: Map<WorkpieceId, WorkpieceSummary>) => void,
  ) {
    super()
  }

  entry(summary: WorkpieceSummary) {
    if (this.cancelled) return
    if (this.buffer) {
      this.buffer.set(summary.id, summary)
      return
    }
    this.onUpdate(prev => new Map(prev).set(summary.id, summary))
  }

  removed(id: WorkpieceId) {
    if (this.cancelled) return
    if (this.buffer) {
      this.buffer.delete(id)
      return
    }
    this.onUpdate(prev => {
      const next = new Map(prev)
      next.delete(id)
      return next
    })
  }

  ready() {
    if (this.cancelled) return
    const initial = this.buffer ?? new Map<WorkpieceId, WorkpieceSummary>()
    this.buffer = null
    this.onReady(initial)
  }

  // local call
  cancel() {
    this.cancelled = true
  }
}

function formatConsoleLogs(logs: BufferedLogEntry[]): string {
  const lines = logs.map(log => {
    const parts = log.message.map(p => (typeof p === 'string' ? p : JSON.stringify(p)))
    return `[${log.source} ${log.level}] ${parts.join(' ')}`
  })
  return 'Console logs:\n' + lines.join('\n')
}

// ─── right-panel tabs ─────────────────────────────────────────────────────────

type RightTab = 'app' | 'code' | 'connections'

function formatHeaderCost(cost: number) {
  if (cost === 0) return '$0'
  if (cost < 0.01) return '<$0.01'
  return `$${cost.toFixed(2)}`
}

// The first tab is named after what the selected workpiece is ("Document" for a gadget built from
// a document blueprint), falling back to "App" when it declares no format. A worktree has no app
// and no bindings, so it gets only Code.
function rightTabs(summary: WorkpieceSummary | undefined): { value: RightTab; label: string }[] {
  if (summary?.type === 'worktree') return [{ value: 'code', label: 'Code' }]
  return [
    { value: 'app', label: formatOf(summary?.output).noun },
    { value: 'code', label: 'Code' },
    { value: 'connections', label: 'Connections' },
  ]
}

// How a workpiece is drawn in tabs and labels: a gadget by its format, a worktree as a branch.
function WorkpieceGlyph({ summary, className }: { summary: WorkpieceSummary; className?: string }) {
  if (summary.type === 'worktree') {
    return <GitBranch size={11} className={className} weight="regular" />
  }
  return <FormatGlyph output={summary.output} size="sm" className={className} weight="regular" />
}

const ACTIVITY_TABS: { value: ActivityView; label: string }[] = [
  { value: 'review', label: 'Needs review' },
  { value: 'auto', label: 'Auto-approval' },
  { value: 'history', label: 'History' },
]

// Names what the pane is showing. `icon` is for the workspace-level views (Activity); a workpiece
// passes its summary instead, so a Doc gets a document glyph rather than the gadget hexagon. Other
// props go to its element, so that a gadget's label can open the gadget's menu.
function PaneLabel({
  icon: LabelIcon,
  iconUrl,
  workpiece,
  title,
  badge,
  ...props
}: Omit<ComponentProps<'div'>, 'title'> & {
  icon?: Icon
  /** An image shown in place of `icon`. */
  iconUrl?: string
  workpiece?: WorkpieceSummary
  title: string
  badge?: string
}) {
  return (
    <div
      {...props}
      title={title}
      className="inline-flex w-full min-w-0 max-w-[180px] items-center gap-1.5 overflow-hidden rounded-lg bg-kumo-tint px-2.5 py-1.5 text-[13px] font-medium tracking-[-0.15px] text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
    >
      {iconUrl
        ? <img src={iconUrl} alt="" className="size-3.5 flex-shrink-0" />
        : LabelIcon
        ? <LabelIcon size={14} weight="bold" className="flex-shrink-0" />
        : workpiece && <WorkpieceGlyph summary={workpiece} className="flex-shrink-0" />}
      <span className="truncate">{title}</span>
      {badge !== undefined && (
        <span className="rounded-full bg-kumo-fill px-1.5 py-0.5 text-[10px] font-medium leading-none text-kumo-subtle">
          {badge}
        </span>
      )}
    </div>
  )
}

// Breathing room left between the open tab and the edge it was scrolled away from, so a tab that
// only just fits doesn't look clipped.
const TAB_REVEAL_MARGIN = 8

// The workpiece tabs in the pane header, shown when the workspace holds more than one, together
// with the previews of the chat's connections. The Outputs rail only shows when the pane is
// closed, so without these an open output gives no sign that the workspace holds others.
function PaneWorkpieceTabs({
  gadgets,
  previews,
  open,
  onSelect,
  onSelectPreview,
  onDelete,
}: {
  gadgets: WorkpieceSummary[]
  previews: readonly ChatConnectionPreview[]
  // The workpiece open, or the key of the preview open (see previewKey).
  open: { workpieceId: WorkpieceId | null } | { previewKey: string }
  onSelect: (id: WorkpieceId) => void
  onSelectPreview: (preview: ConnectionPreview) => void
  // Asks to delete a gadget, from its tab's right-click menu; the caller confirms it.
  onDelete: (gadget: GadgetSummary) => void
}) {
  const activeId = 'workpieceId' in open ? open.workpieceId : null
  const activePreview = 'previewKey' in open ? open.previewKey : null
  const scrollerRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLButtonElement>(null)

  // Whatever is open must be fully readable; the rest may sit off-scroll. Once per selection
  // change isn't enough, because the layout keeps moving afterwards: the pane animates its width,
  // and a new output's title arrives after its tab first renders. So re-run on the next frame and
  // on every resize of the strip.
  //
  // Scrolls the strip by hand rather than with scrollIntoView, which is free to scroll every
  // scrollable ancestor, including the page.
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return

    const reveal = () => {
      const active = activeRef.current
      if (!active) return
      const tab = active.getBoundingClientRect()
      const view = scroller.getBoundingClientRect()
      if (tab.right > view.right) {
        scroller.scrollLeft += tab.right - view.right + TAB_REVEAL_MARGIN
      } else if (tab.left < view.left) {
        scroller.scrollLeft -= view.left - tab.left + TAB_REVEAL_MARGIN
      }
    }

    reveal()
    const frame = requestAnimationFrame(reveal)
    // Catches the pane's width animation, which changes the strip's size for ~200ms after this runs.
    const observer = new ResizeObserver(reveal)
    observer.observe(scroller)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [activeId, activePreview, gadgets, previews])

  return (
    <div
      ref={scrollerRef}
      className="hide-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
    >
      {gadgets.map(gadget => {
        const active = gadget.id === activeId
        const tab = (
          <button
            key={gadget.id}
            ref={active ? activeRef : undefined}
            type="button"
            onClick={() => onSelect(gadget.id)}
            title={gadget.title}
            aria-current={active ? 'page' : undefined}
            // The open one gets room for its whole name; the others yield first.
            className={`inline-flex flex-shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium tracking-[-0.15px] transition-colors duration-150 ${
              active
                ? 'max-w-[240px] bg-kumo-tint text-kumo-default'
                : 'max-w-[150px] text-kumo-subtle hover:bg-kumo-tint/50 hover:text-kumo-default data-[popup-open]:bg-kumo-tint/50 data-[popup-open]:text-kumo-default'
            }`}
          >
            <WorkpieceGlyph summary={gadget} className="flex-shrink-0" />
            <span className="truncate">{gadget.title}</span>
            {gadget.type === 'gadget' && gadget.chatId !== undefined && (
              <span className="flex-shrink-0 rounded-full bg-kumo-fill px-1.5 py-0.5 text-[10px] font-medium leading-none text-kumo-subtle">
                Draft
              </span>
            )}
          </button>
        )
        // A worktree is the chat's own and goes with it.
        return gadget.type === 'gadget'
          ? <GadgetContextMenu key={gadget.id} trigger={tab} onDelete={() => onDelete(gadget)} />
          : tab
      })}
      {previews.map(({ preview, hasPending }) => {
        const key = previewKey(preview)
        const isActive = key === activePreview
        return (
          <button
            key={key}
            ref={isActive ? activeRef : undefined}
            type="button"
            onClick={() => onSelectPreview(preview)}
            title={preview.title}
            aria-current={isActive ? 'page' : undefined}
            className={`inline-flex flex-shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium tracking-[-0.15px] transition-colors duration-150 ${
              isActive
                ? 'max-w-[240px] bg-kumo-tint text-kumo-default'
                : 'max-w-[150px] text-kumo-subtle hover:bg-kumo-tint/50 hover:text-kumo-default'
            }`}
          >
            {preview.iconUrl
              ? <img src={preview.iconUrl} alt="" className="size-3.5 flex-shrink-0" />
              : <FileText size={14} weight="bold" className="flex-shrink-0" />}
            <span className="truncate">{preview.title}</span>
            {hasPending && (
              <span role="img" aria-label="Changes waiting" className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-kumo-brand" />
            )}
          </button>
        )
      })}
    </div>
  )
}

function PaneTab({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean
  label: string
  count?: number
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`relative flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[12.5px] font-medium tracking-[-0.15px] transition-colors duration-150 ${
        active ? 'bg-kumo-tint text-kumo-default' : 'text-kumo-subtle hover:text-kumo-default'
      }`}
    >
      {label}
      <CountBadge count={count ?? 0} />
    </button>
  )
}

const CHAT_WIDTH_STORAGE_KEY = 'gadgets:workshop:chatWidth'
const APP_RAIL_EXPANDED_STORAGE_KEY = 'gadgets:workshop:appRailExpanded'
const MIN_CHAT_WIDTH = 280
const MIN_WORKSPACE_WIDTH = 400
const DEFAULT_CHAT_WIDTH = 420
const WORKSPACE_TRANSITION_MS = 200

const isBrowser = typeof window !== 'undefined'

// Below Tailwind's `md` breakpoint the chat and the workspace pane take turns filling the screen
// (the `max-md:` classes in the layout below), where above it they sit side by side. The query is
// the one `max-md:` compiles to, so the two agree at fractional widths and at any root font size.
const SINGLE_PANE_QUERY = '(width < 48rem)'
const isSinglePaneLayout = () => window.matchMedia?.(SINGLE_PANE_QUERY).matches ?? false
// For what renders by the layout, so it follows a rotation or a resize across the breakpoint.
const subscribeToSinglePaneLayout = (onChange: () => void) => {
  const query = window.matchMedia?.(SINGLE_PANE_QUERY)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

function clampChatWidth(width: number) {
  if (!isBrowser) return Math.max(MIN_CHAT_WIDTH, Math.min(DEFAULT_CHAT_WIDTH, width))
  const max = Math.max(MIN_CHAT_WIDTH, window.innerWidth - MIN_WORKSPACE_WIDTH)
  return Math.max(MIN_CHAT_WIDTH, Math.min(max, width))
}

function getInitialChatWidth() {
  if (!isBrowser) return DEFAULT_CHAT_WIDTH
  const fallback = Math.min(DEFAULT_CHAT_WIDTH, Math.floor(window.innerWidth * 0.38))
  let parsed = NaN
  try {
    const stored = window.localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)
    if (stored) parsed = Number(stored)
  } catch {
    // private mode / sandboxed iframes
  }
  return clampChatWidth(Number.isFinite(parsed) ? parsed : fallback)
}

function getInitialAppRailExpanded(): boolean {
  if (!isBrowser) return true
  try {
    return window.localStorage.getItem(APP_RAIL_EXPANDED_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

// The menu item that opens the "Update from blueprint" dialog, in the desktop and mobile menus.
const UpdateFromBlueprintLabel = ({ updateAvailable }: { updateAvailable: boolean }) => (
  <>
    <span className="min-w-0 flex-1">Update from blueprint…</span>
    {updateAvailable && (
      <span className="ml-3 flex-shrink-0 text-[11px] leading-4 font-medium text-kumo-brand">
        Update available
      </span>
    )}
  </>
)

function NoGadgetPlaceholder({ height }: { height: string }) {
  return (
    <div className="flex items-center justify-center px-6 text-center" style={{ height }}>
      <div className="max-w-[360px]">
        <p className="m-0 text-[15px] leading-[22px] font-semibold tracking-[-0.3px] text-kumo-default">
          No gadgets yet
        </p>
        <p className="mt-1.5 mb-0 text-[13px] leading-[19px] tracking-[-0.25px] text-kumo-subtle">
          Ask the agent in chat to build something, and it will appear here.
        </p>
      </div>
    </div>
  )
}

// ─── component ────────────────────────────────────────────────────────────────

export default function GadgetEditor() {
  const params = useParams({ strict: false }) as { id?: string }
  const id = params.id
  const navigate = useNavigate()
  const { authenticatedApi, currentUser, isCurrentUserConfirmed } = useAuthenticatedApi()
  const publicApi = useRpcStub()

  const { chat: chatParam, agent: agentParam, w: workpieceParam, at: atParam, showChat: showChatParam } =
    useSearch({ strict: false }) as { chat?: number; agent?: number; w?: number; at?: string; showChat?: true }
  const urlChatId = chatParam !== undefined ? chatParam : null
  const agentChatId = agentParam !== undefined ? agentParam : null
  const urlWorkpieceId = workpieceParam !== undefined ? workpieceParam : null

  // ── toasts ─────────────────────────────────────────────────────────────────────
  const toasts = useKumoToastManager()

  // ── core state ──────────────────────────────────────────────────────────────
  // The workspace's workpiece list (gadget-type workpieces only in v1), kept live via
  // subscribeToWorkpieces(). `workpiecesReady` flips once the initial listing has arrived.
  const [workpieces, setWorkpieces] = useState<Map<WorkpieceId, WorkpieceSummary>>(new Map())
  const [workpiecesReady, setWorkpiecesReady] = useState(false)
  // The workspace the per-workspace state was last reset for.
  const [resetWorkspaceId, setResetWorkspaceId] = useState(id)
  const knownWorkpieceIdsRef = useRef<Set<WorkpieceId> | null>(null)
  // GadgetClient stub for the currently-selected gadget workpiece. Per-gadget operations (UI
  // bundle, RPC connection, bindings, blueprints) go through this stub. Null while the workspace
  // has no (visible) gadgets, and while a use-only collaborator's gadget is being admitted. A
  // use-only collaborator who may only view a gadget (see Overseer.isViewOnly) instead
  // holds that static snapshot (see Overseer.getGadgetSnapshot), taken at `refreshedAt`.
  const [gadget, setGadget] = useState<
    | { id: WorkpieceId; kind: 'live'; stub: RpcStub<GadgetClient> }
    | { id: WorkpieceId; kind: 'snapshot'; stub: RpcStub<GadgetSnapshotClient>; refreshedAt: Date }
    | null
  >(null)

  // ── title editing ────────────────────────────────────────────────────────────
  const [isEditingTitle, setIsEditingTitle] = useState(false)
  const isEditingTitleRef = useRef(false)
  isEditingTitleRef.current = isEditingTitle
  const [titleInput, setTitleInput] = useState('')

  const rpcConnectionLost = useConnectionLost()
  const {
    overseer,
    metadata,
    error,
    connectionLost,
    observerConfig,
    createObserverConfigCallback,
    retry: retryOpen,
    cancelObserverConfig,
    updateTitle,
  } = useWorkspaceOpen({
    id,
    authenticatedApi,
    onMetadata: nextMetadata => {
      if (!isEditingTitleRef.current) setTitleInput(nextMetadata.title)
    },
    onShareKeyConsumed: () => {
      // Keep the gadget a link to one gadget opens on; drop the rest of the address.
      if (id) navigate({
        to: '/workspace/$id',
        params: { id },
        search: urlWorkpieceId === null ? {} : { w: urlWorkpieceId, at: atParam },
        replace: true,
      })
    },
    onInvalidShareKey: () => {
      toasts.add({ title: 'Invalid or expired share link.', variant: 'error' })
    },
  })
  const [userInfo, setUserInfo] = useState<AiChatAuthorInfo | null>(null)

  // The workspace-level flag covers reopen failures; the socket-level flag covers the outage
  // window itself, during which the dead stub stays published and no reopen is attempted yet.
  const showReconnecting = connectionLost || rpcConnectionLost

  // ── role gating ────────────────────────────────────────────────────────────────
  // "use"-role collaborators receive a restricted overseer that only permits rendering and
  // interacting with the gadget's deployed UI. We render the minimal use-only view for them (see
  // the early return below). Editor-only RPCs are fired speculatively regardless of role: the
  // restricted overseer denies the ones that matter and returns inert results for the two
  // telemetry subscriptions this component opens, so no client-side gating is needed here.
  const isUseOnly = metadata?.role === 'use'

  // ── layout ───────────────────────────────────────────────────────────────────
  const [chatWidth, setChatWidth] = useState(getInitialChatWidth)
  const chatWidthRef = useRef(chatWidth)
  const [isResizing, setIsResizing] = useState(false)
  const [chosenTab, setActiveTab] = useState<RightTab>('app')
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView | null>(() =>
    getStoredWorkspaceView(id)
  )
  const [workspaceTransitionEnabled, setWorkspaceTransitionEnabled] = useState(false)
  const activityReturnViewRef = useRef<WorkspaceView | null>(null)
  const [activityView, setActivityView] = useState<ActivityView>('history')
  // What the pane goes on showing while it animates closed.
  const [closingPane, setClosingPane] = useState<'activity' | 'preview' | null>(null)
  // The preview the pane last showed, kept once it moves on: the composer may still offer it, and
  // the pane shows it as it closes.
  const [connectionPreview, setConnectionPreview] = useState<ConnectionPreview | null>(null)
  // How many resources were created from an open preview: its pane is opened anew on each.
  const [previewsCreated, setPreviewsCreated] = useState(0)
  const [shareModalOpen, setShareModalOpen] = useState(false)
  // The gadget the share dialog shares, or null when it invites people to the whole workspace.
  const [sharedGadgetId, setSharedGadgetId] = useState<WorkpieceId | null>(null)
  const openShareModal = (gadgetId: WorkpieceId | null) => {
    setSharedGadgetId(gadgetId)
    setShareModalOpen(true)
  }
  const [blueprintModalOpen, setBlueprintModalOpen] = useState(false)
  const [blueprintUpdateDialogOpen, setBlueprintUpdateDialogOpen] = useState(false)
  const [workpieceRailExpanded, setWorkpieceRailExpanded] = useState(getInitialAppRailExpanded)
  const workpieceRailWidth = workpieceRailExpanded
    ? WORKPIECE_RAIL_EXPANDED_WIDTH
    : WORKPIECE_RAIL_COLLAPSED_WIDTH
  const handleWorkpieceRailExpandedChange = useCallback((expanded: boolean) => {
    setWorkspaceTransitionEnabled(true)
    setWorkpieceRailExpanded(expanded)
    try {
      window.localStorage.setItem(APP_RAIL_EXPANDED_STORAGE_KEY, String(expanded))
    } catch {
      // The preference still works for the current session when storage is unavailable.
    }
  }, [])

  // Fullscreen gadget mode — renders the gadget iframe as an overlay covering the whole page.
  // Tied to the URL hash (#fullscreen) so the state is bookmarkable and survives reloads.
  const [isGadgetFullscreen, setIsGadgetFullscreen] = useState(
    () => typeof window !== 'undefined' && window.location.hash === '#fullscreen'
  )

  useEffect(() => {
    const onHashChange = () => {
      setIsGadgetFullscreen(window.location.hash === '#fullscreen')
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  // Element that had focus before entering fullscreen; we restore focus to it on exit so
  // keyboard users aren't stranded.
  const focusBeforeFullscreenRef = useRef<HTMLElement | null>(null)
  // Fullscreen overlay wrapper — we focus this on enter to move focus out of the now-occluded
  // Enter button. From here, Tab moves into the iframe.
  const fullscreenOverlayRef = useRef<HTMLDivElement>(null)
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null)

  const enterGadgetFullscreen = useCallback(() => {
    if (window.location.hash !== '#fullscreen') {
      // pushState so the browser Back button also exits fullscreen — natural for many users
      // and helpful for bookmarks: a bookmarked /workspace/foo#fullscreen can still go Back to a
      // useful (non-fullscreen) state if there's prior history.
      window.history.pushState(null, '', '#fullscreen')
    }
    focusBeforeFullscreenRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setIsGadgetFullscreen(true)
  }, [])

  // Move focus into the overlay when entering fullscreen, and back to the prior element on exit.
  useEffect(() => {
    if (isGadgetFullscreen) {
      fullscreenOverlayRef.current?.focus()
    } else if (focusBeforeFullscreenRef.current) {
      if (focusBeforeFullscreenRef.current.isConnected) {
        focusBeforeFullscreenRef.current.focus()
      } else {
        mobileMenuButtonRef.current?.focus()
      }
      focusBeforeFullscreenRef.current = null
    }
  }, [isGadgetFullscreen])

  const exitGadgetFullscreen = useCallback(() => {
    if (window.location.hash === '#fullscreen') {
      // Replace the hash without growing the history stack.
      const { pathname, search } = window.location
      window.history.replaceState(null, '', `${pathname}${search}`)
    }
    setIsGadgetFullscreen(false)
  }, [])

  // Escape exits fullscreen. When focus is in the workshop chrome this listener catches it
  // directly; when focus is in the gadget iframe, the iframe forwards Escape via postMessage
  // (see GadgetUI's `onIframeEscape`).
  useEffect(() => {
    if (!isGadgetFullscreen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') exitGadgetFullscreen()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isGadgetFullscreen, exitGadgetFullscreen])

  // ── code / chat state ────────────────────────────────────────────────────────
  const [uiReloadTrigger, setUiReloadTrigger] = useState(0)
  // Shared by the chat and the Activity rule list, which can each change a rule the other is
  // reading.
  const autoApproval = useAutoApprovalChannel()
  // The selected chat's code-branch snapshot (see ChatCodeChanges in ChatInterface): its code
  // base and the current epoch's recorded changes, plumbed from the chat subscription into the
  // code view, which layers them over the per-pin commit-derived doc base.
  const [chatChanges, setChatChanges] = useState<ChatCodeChanges | undefined>(undefined)
  // For the Activity page's review tab.
  const [chatsWithChanges, setChatsWithChanges] = useState<readonly ChatWithChanges[]>([])
  // The selected chat's live (unmaterialized) change row stream, stable per chat; the code view
  // subscribes to it rather than reading rows through renders (see ChatLiveChangeRows).
  const [liveRows, setLiveRows] = useState<ChatLiveChangeRows | undefined>(undefined)
  // The selected chat's live edit-preview stream (the agent's in-progress writeFile/editFile
  // content), likewise subscription-shaped (see ChatLiveEditPreviews).
  const [liveEditPreviews, setLiveEditPreviews] =
    useState<ChatLiveEditPreviews | undefined>(undefined)
  // The selected chat's uncommitted content as the code view holds it, plumbed the other way:
  // the chat reads it to look for unresolved merge conflicts before accepting.
  const [chatContent, setChatContent] = useState<ChatContentReader | undefined>(undefined)
  const [streamingActiveFileState, setStreamingActiveFileState] = useState<{
    chatId: number
    file: ActiveFileTarget | null | undefined
  } | null>(null)
  const [hasCode, setHasCode] = useState<boolean | null>(null)
  const [chatCount, setChatCount] = useState<number | null>(null)
  const [hasChatZero, setHasChatZero] = useState(false)
  const [_hasBindings, setHasBindings] = useState(false)
  const [agentActivity, setAgentActivity] = useState<{chatId: number | null; active: boolean}>({
    chatId: null, active: false,
  })
  // The workpieces any chat proposes changes to (see AiChatMetadata.proposedChangeWorkpieces).
  const [anyChatProposedWorkpieces, setAnyChatProposedWorkpieces] =
    useState<readonly WorkpieceId[]>([])
  // The workpieces the selected chat proposes changes to (see
  // AiChatMetadata.proposedChangeWorkpieces): drives per-gadget draft previews below.
  const [selectedChatProposedWorkpieces, setSelectedChatProposedWorkpieces] =
    useState<readonly WorkpieceId[]>([])
  // Whether the selected chat is forked, which puts a connection's preview on its branch.
  const [selectedChatForked, setSelectedChatForked] = useState(false)
  const selectedChatId = urlChatId
  const chatListReady = chatCount !== null
  const singleInitialChat = chatCount === 1 && hasChatZero
  const [userNavigatedToList, setUserNavigatedToList] = useState(false)

  // Gadgets are the workspace's apps: the ones that can be the open app, be previewed, hold
  // bindings, and be persisted as the workspace's view. Worktrees are chat-private repositories
  // with only code to show; they ride alongside as pending gadgets do, and never affect the
  // workspace's layout mode: a second chat shares nothing with the first until an accepted gadget
  // exists.
  const allGadgets = useMemo(() => {
    return [...workpieces.values()]
      .filter((w): w is GadgetSummary => w.type === 'gadget')
      .toSorted((a, b) => a.id - b.id)
  }, [workpieces])
  const allWorktrees = useMemo(() => {
    return [...workpieces.values()]
      .filter((w): w is WorktreeSummary => w.type === 'worktree')
      .toSorted((a, b) => a.id - b.id)
  }, [workpieces])
  const isWorktreeId = (workpieceId: WorkpieceId) => workpieces.get(workpieceId)?.type === 'worktree'

  // Whether an accepted gadget exists, known synchronously from the workpiece summaries (every
  // permanent gadget has a head commit; a draft has none). Not the code view's `hasCode`, which
  // reflects whichever workpiece is selected -- a worktree included -- and on the first accept
  // arrives only after the new head's tree loads.
  const hasCommittedCode = allGadgets.some(g => g.commitId !== undefined)

  // Before any gadget has been accepted, a single-thread workspace conceptually only has one
  // useful conversation, so keep chat 0 selected even if the URL has not caught up yet. As soon as
  // an accepted gadget exists, dropping back to the chat list should become possible.
  const pinInitialChatSelection =
    singleInitialChat && !hasCommittedCode && !userNavigatedToList
  // The chat the user works in, which the gadget pane follows: its drafts, the preview, the
  // console logs. A spawned agent's chat is never it, though one can be shown over it.
  const workingChatId = selectedChatId ?? (pinInitialChatSelection ? 0 : null)
  const shownChatId = agentChatId ?? workingChatId
  // A preview shows its chat's changes, read on that chat's branch: leaving the chat closes it,
  // and the composer of the chat shown instead is not offered it.
  if (workspaceView?.mode === 'preview' && workspaceView.chatId !== shownChatId) {
    setWorkspaceView(closedWorkspaceView(workspaceView.appId ?? null))
  }
  const [connectionPreviewChatId, setConnectionPreviewChatId] = useState(shownChatId)
  if (connectionPreviewChatId !== shownChatId) {
    setConnectionPreviewChatId(shownChatId)
    setConnectionPreview(null)
  }

  // ── workpiece selection ──────────────────────────────────────────────────────

  // The format a workpiece was built as, for surfaces that only know an id (the chat's "created
  // app" cards, the tool-call rows). Read from the live workpiece list, so it stays correct as the
  // workspace changes.
  //
  // Keyed on the formats, not on the workpiece list: this feeds buildChatDisplayEntries(), which
  // rebuilds the whole transcript when its inputs change, while `workpieces` is replaced by every
  // unrelated update.
  const workpieceOutputsRef = useRef(new Map<WorkpieceId, BlueprintOutput>())
  const outputSignature = useMemo(() => {
    const outputs = new Map<WorkpieceId, BlueprintOutput>()
    for (const workpiece of workpieces.values()) {
      if (workpiece.type === 'gadget' && workpiece.output) outputs.set(workpiece.id, workpiece.output)
    }
    workpieceOutputsRef.current = outputs
    return JSON.stringify([...outputs])
  }, [workpieces])
  const outputOfWorkpiece = useCallback(
    (workpieceId: WorkpieceId) => workpieceOutputsRef.current.get(workpieceId),
    [outputSignature],
  )

  const visibleGadgets = useMemo(() => {
    return allGadgets.filter(w =>
      w.chatId === undefined || w.chatId === workingChatId)
  }, [allGadgets, workingChatId])

  // Everything the pane can show for the working chat: the visible gadgets, then the chat's own
  // worktrees (a worktree is chat-scoped for its whole life, exactly as a pending gadget is
  // until accepted), and those of a spawned agent's chat shown over it, the one kind of
  // workpiece such a chat can own.
  const visibleWorkpieces: WorkpieceSummary[] = useMemo(() => [
    ...visibleGadgets,
    ...allWorktrees.filter(w => w.chatId === workingChatId),
    ...agentChatId !== null ? allWorktrees.filter(w => w.chatId === agentChatId) : [],
  ], [visibleGadgets, allWorktrees, workingChatId, agentChatId])

  // Gadgets still pending (created within) the selected chat: their chat content builds up from
  // nothing rather than from a pinned commit (see WorkpieceCodeInterface's pendingGadgetIds).
  const pendingGadgetIds = useMemo(() => new Set(
    allGadgets.filter(w => w.chatId !== undefined && w.chatId === workingChatId)
      .map(w => w.id)
  ), [allGadgets, workingChatId])

  const selectedWorkpieceId = useMemo(() => selectWorkpiece({
    urlWorkpieceId,
    view: workspaceView,
    visibleWorkpieces,
    visibleGadgets,
    defaultGadgetId: metadata?.defaultGadgetId,
  }), [urlWorkpieceId, workspaceView, visibleWorkpieces, visibleGadgets, metadata?.defaultGadgetId])
  // For leaving the pane's view without moving the selection. The workspace reset clears it, so a
  // view built before the next render can't name the previous workspace's workpiece.
  const selectedWorkpieceIdRef = useRef(selectedWorkpieceId)
  selectedWorkpieceIdRef.current = selectedWorkpieceId

  const selectedWorkpieceSummary = selectedWorkpieceId !== null
    ? visibleWorkpieces.find(g => g.id === selectedWorkpieceId)
    : undefined
  // The selected workpiece when it is a gadget: the app-only surfaces (preview, Connections,
  // export, blueprints) key off this and render their empty states for a worktree.
  const selectedGadgetSummary =
    selectedWorkpieceSummary?.type === 'gadget' ? selectedWorkpieceSummary : undefined
  // The chat whose code the pane shows: the selected workpiece's own, if it is chat-scoped (a
  // draft of the working chat, or a worktree of it or of the agent chat shown over it), else the
  // working chat. A gadget never belongs to a spawned agent's chat, so neither does the frame.
  const paneChatId = selectedWorkpieceSummary?.chatId ?? workingChatId
  const isViewActive = agentActivity.chatId === paneChatId && agentActivity.active
  const isAgentActive = paneChatId !== null && isViewActive
  const selectedGadgetId = selectedGadgetSummary?.id ?? null
  const gadgetSaveScope = id !== undefined && selectedGadgetId !== null
    ? { workspaceId: id, workpieceId: selectedGadgetId } : undefined
  // A gadget still pending in a chat has no committed code for an update to be merged into.
  const canUpdateFromBlueprint = selectedGadgetSummary?.commitId !== undefined
  // An upstream that names no blueprint records that the gadget was built from scratch, so there
  // is no blueprint whose update it could sensibly take. No upstream at all is different: the
  // gadget's origin is unknown, or this is a "use" collaborator's view, which is not told.
  const builtFromScratch = selectedGadgetSummary?.upstream !== undefined &&
    selectedGadgetSummary.upstream.blueprintId === undefined
  const blueprintUpdateAvailable =
    useBlueprintUpdateAvailable(publicApi, selectedGadgetSummary?.upstream)
  // A worktree has only Code; the chosen tab is remembered for the next gadget.
  const activeTab: RightTab = selectedWorkpieceSummary?.type === 'worktree' ? 'code' : chosenTab

  // Lazily normalize legacy "open" preferences once the accepted app list is known. Draft apps
  // remain session-only until accepted; at that point this effect persists them automatically.
  // A worktree is never persisted: it is chat-scoped and has no app.
  useEffect(() => {
    if (!id || !workpiecesReady || workspaceView?.mode !== 'app') return

    if (workspaceView.appId !== undefined) {
      const chosen = workpieces.get(workspaceView.appId)
      if (chosen?.type === 'worktree' || chosen?.chatId !== undefined) return
      if (chosen) {
        persistWorkspaceView(id, { mode: 'app', appId: chosen.id })
        return
      }
    }

    const acceptedApps = allGadgets.filter(g => g.chatId === undefined)
    const fallback = acceptedApps.find(g => g.id === metadata?.defaultGadgetId)
      ?? acceptedApps[0]
    if (fallback) {
      const normalized = { mode: 'app', appId: fallback.id } as const
      setWorkspaceView(normalized)
      persistWorkspaceView(id, normalized)
    } else {
      const normalized = { mode: 'chat' } as const
      setWorkspaceView(normalized)
      persistWorkspaceView(id, normalized)
    }
  }, [id, workpiecesReady, workspaceView, workpieces, allGadgets, metadata?.defaultGadgetId])

  // The stub for the selected gadget arrives via an effect; during a switch it briefly lags the
  // selection, in which case gadget-dependent views render their empty states for a frame.
  const selectedGadget = gadget !== null && gadget.id === selectedGadgetId ? gadget : null
  // Editor views hold only a live gadget; a snapshot is rendered by GadgetUseView alone.
  const selectedGadgetStub = selectedGadget?.kind === 'live' ? selectedGadget.stub : null
  // Only the pane chat's streaming drives this editor. Everything downstream then narrows it
  // further to the selected workpiece.
  const streamingActiveFile = streamingActiveFileState?.chatId === paneChatId
    ? streamingActiveFileState.file
    : undefined
  // The file the agent is streaming edits into, when it is in the selected workpiece. (Edits
  // going to a different one instead auto-switch the picker; see the effect below.)
  const streamingActiveFileForSelected =
    streamingActiveFile != null && streamingActiveFile.workpieceId === selectedWorkpieceId
      ? streamingActiveFile.filename
      : undefined

  const overseerStub = overseer?.stub ?? null
  const { pending: pendingActions } = useActions(overseerStub)
  // Hook bindings change once in a while; fold the entry stream into a signature over just the
  // bindHook enable states, in state only when it changes, so the refetch below isn't driven at
  // animation rate. listHooks() is the authoritative initial source; entries only trigger
  // refetches. useActionEntries replays already-received entries on mount, repopulating the ref
  // after the reset when the stub changes.
  const hookStatesRef = useRef(new Map<number, string>())
  const [hookSignature, setHookSignature] = useState('')
  useEffect(() => {
    hookStatesRef.current = new Map()
    setHookSignature('')
  }, [overseerStub])
  useActionEntries(overseerStub, record => {
    if (record.type !== 'bindHook') return
    hookStatesRef.current.set(record.id, `${record.hookId}:${record.enabled}`)
    setHookSignature([...hookStatesRef.current.values()].join())
  })
  const [hookedGadgetIds, setHookedGadgetIds] = useState<ReadonlySet<WorkpieceId>>(NO_GADGETS)
  useEffect(() => {
    if (!overseer || metadata === null || isUseOnly) return
    let cancelled = false
    overseer.stub.listHooks()
      .then(hooks => {
        if (!cancelled) setHookedGadgetIds(new Set(hooks.filter(h => h.enabled).map(h => h.gadgetId)))
      })
      .catch(err => reportIssue('gadget-hook-indicators.load', err))
    // Clear on teardown so a workspace switch never shows the previous workspace's indicators.
    return () => { cancelled = true; setHookedGadgetIds(NO_GADGETS) }
  }, [overseer, hookSignature, metadata !== null, isUseOnly])
  const pendingActionCount = pendingActions.length

  // Whether the *selected* gadget has code. When none is selected, the code interface is either
  // unmounted or showing a worktree, whose code doesn't bear on the layout mode.
  const effectiveHasCode = selectedGadgetSummary !== undefined
    ? hasCode
    : workpiecesReady ? false : null

  const codeStateReady = effectiveHasCode !== null
  const hasCodeRelatedState = effectiveHasCode === true
    // (A chat may also propose worktrees, and edits to an agent spawner's bindings.)
    || anyChatProposedWorkpieces.some(w => workpieces.get(w)?.type === 'gadget')
    || (streamingActiveFile != null && !isWorktreeId(streamingActiveFile.workpieceId))
  const layoutModeReady = chatListReady && (codeStateReady || hasCodeRelatedState)

  // Use-only shells stay visible during gadget admission so the picker can switch away. Builders
  // wait for the first selected-gadget stub before rendering the editor.
  const workspaceLoading = !metadata || !overseer || !workpiecesReady ||
    (!isUseOnly && selectedGadgetId !== null && gadget === null)
  // layoutModeReady survives a failed reopen and its retry, which show error and loading pages.
  const chatRendered = layoutModeReady && !error && !workspaceLoading

  // Wait for all initial subscriptions before choosing the new-workspace chat-only layout.
  // `hasCommittedCode` matters here too: on the first accept the proposed changes clear before the
  // new head's tree arrives, and simple mode must not flash on during that window -- the
  // URL-alignment effect below would strip the chat from the URL. (Kept out of layoutModeReady /
  // hasCodeRelatedState so initial-load sequencing is unchanged.)
  const simpleMode = layoutModeReady && !hasCodeRelatedState && !hasCommittedCode
    && singleInitialChat && visibleGadgets.length <= 1
  // The rail lists every workpiece in the workspace (picking another chat's draft or worktree
  // navigates to that chat), but the pane can only show one visible for the selected chat, so
  // it opens for an app only when there is one: with no chat selected in a workspace of drafts
  // and worktrees alone, an open pane would be empty -- and on mobile would replace the chat
  // list.
  const hasAnyApps = allGadgets.length > 0 || allWorktrees.length > 0
  const hasVisibleWorkpieces = visibleWorkpieces.length > 0
  const showingActivity = workspaceView?.mode === 'activity'
  const showingPreview = workspaceView?.mode === 'preview'
  const showFullEditor = layoutModeReady && (
    showingActivity || showingPreview ||
      (hasVisibleWorkpieces && (workspaceView === null ? !simpleMode : workspaceView.mode === 'app'))
  )
  const paneShowsActivity = showingActivity || closingPane === 'activity'
  const panePreview = workspaceView?.mode === 'preview' ? workspaceView.preview
    : closingPane === 'preview' ? connectionPreview : null
  // Whether the pane shows the selected workpiece, rather than activity or a preview, or nothing
  // as it closes on those.
  const paneShowsWorkpiece = !showingActivity && !showingPreview && closingPane === null
  const previewLabel = panePreview && (
    <PaneLabel icon={FileText} iconUrl={panePreview.iconUrl} title={panePreview.title} />
  )
  useEffect(() => {
    if (!closingPane) return
    const timeout = window.setTimeout(() => setClosingPane(null), WORKSPACE_TRANSITION_MS)
    return () => window.clearTimeout(timeout)
  }, [closingPane])
  // Whether the pane has come to its width since it opened, which a preview's frame waits for.
  const [paneOpened, setPaneOpened] = useState(showFullEditor)
  useEffect(() => {
    if (!showFullEditor) {
      setPaneOpened(false)
      return
    }
    const timeout = window.setTimeout(() => setPaneOpened(true), workspaceTransitionEnabled ? WORKSPACE_TRANSITION_MS : 0)
    return () => window.clearTimeout(timeout)
  }, [showFullEditor, workspaceTransitionEnabled])
  const workspaceTransitionClass = workspaceTransitionEnabled && !isResizing
    ? 'transition-[width,opacity] duration-200 ease-out'
    : ''

  // Show the selected chat's draft only when it proposes changes to the *selected* gadget: a
  // chat that touched some other gadget would otherwise run this one as a needlessly separate
  // chat-scoped instance with identical code (the backend applies the same per-gadget rule in
  // getGadgetFacetFetcher). The list is of the gadgets that run on the chat's branch
  // (AiChatMetadata.branchGadgets), by the same rule as the backend's.
  const previewChatId =
    workingChatId !== null && selectedGadgetId !== null &&
        selectedChatProposedWorkpieces.includes(selectedGadgetId)
      ? workingChatId
      : undefined

  // ── console log buffering ────────────────────────────────────────────────────
  const consoleLogSubscriberRef = useRef(new ConsoleLogSubscriberImpl())
  const consoleLogBufferRef = useRef<BufferedLogEntry[]>([])
  const [consoleLogCount, setConsoleLogCount] = useState(0)
  const workingChatIdRef = useRef(workingChatId)
  workingChatIdRef.current = workingChatId
  const paneChatIdRef = useRef(paneChatId)
  paneChatIdRef.current = paneChatId
  consoleLogSubscriberRef.current.selectedChatIdRef = workingChatIdRef
  consoleLogSubscriberRef.current.logBufferRef = consoleLogBufferRef
  consoleLogSubscriberRef.current.onBufferUpdated = () =>
    setConsoleLogCount(consoleLogBufferRef.current.length)

  useEffect(() => {
    consoleLogBufferRef.current = []
    setConsoleLogCount(0)
  }, [workingChatId])

  // The gadget's logs are the working chat's, offered to its agent only. They wait while a spawned
  // agent's chat is shown over it.
  const shownConsoleLogCount = agentChatId === null ? consoleLogCount : 0

  const consumeConsoleLogs = useCallback((): string => {
    const logs = consoleLogBufferRef.current
    consoleLogBufferRef.current = []
    setConsoleLogCount(0)
    return formatConsoleLogs(logs)
  }, [])

  const discardConsoleLogs = useCallback(() => {
    consoleLogBufferRef.current = []
    setConsoleLogCount(0)
  }, [])

  chatWidthRef.current = chatWidth

  const handleClientConsoleLog = useCallback((log: ConsoleLogEvent) => {
    const method = (console as any)[log.level] ?? console.log
    method('client:', ...log.message)
    if (workingChatIdRef.current !== null) {
      consoleLogBufferRef.current.push({ ...log, source: 'client' as const })
      setConsoleLogCount(consoleLogBufferRef.current.length)
    }
  }, [])

  const persistChatWidth = useCallback((width: number) => {
    try {
      window.localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, String(Math.round(width)))
    } catch {
      // private mode / sandboxed iframes
    }
  }, [])

  const setWorkspaceVisibility = useCallback((visibility: 'open' | 'closed', appId?: WorkpieceId) => {
    setWorkspaceTransitionEnabled(true)
    setClosingPane(null)
    activityReturnViewRef.current = null
    if (visibility === 'closed') {
      const view = closedWorkspaceView(selectedWorkpieceIdRef.current)
      setWorkspaceView(view)
      if (id) persistWorkspaceView(id, view)
    } else {
      // Opening a draft is intentionally session-only. The normalization effect persists it if
      // and when the app is accepted.
      setWorkspaceView(view => openedWorkspaceView(view, appId))
    }
  }, [id])

  // Arriving with ?w= (from the Outputs page, say) has to show that workpiece, not whichever view
  // this workspace was last left on -- selectedGadgetId already honours the parameter, but the
  // stored view is what decides whether the pane shows an app at all.
  //
  // Honoured once per workpiece so it doesn't reopen the pane when the user closes it while the
  // parameter is still in the URL.
  const openedWorkpieceParamRef = useRef<WorkpieceId | null>(null)
  useEffect(() => {
    if (!workpiecesReady || urlWorkpieceId === null) return
    if (openedWorkpieceParamRef.current === urlWorkpieceId) return
    if (!visibleWorkpieces.some(g => g.id === urlWorkpieceId)) return
    openedWorkpieceParamRef.current = urlWorkpieceId
    setWorkspaceVisibility('open', urlWorkpieceId)
  }, [workpiecesReady, urlWorkpieceId, visibleWorkpieces, setWorkspaceVisibility])

  // ── focus ─────────────────────────────────────────────────────────────────────
  const focusUrl = useFocusUrl({
    workspaceId: id,
    urlWorkpieceId,
    at: atParam,
    selectedGadgetId,
    // A use-only view has no chats, and no pending gadgets to wait for. The editor stays mounted
    // when it moves to another workspace, so until the reset below has run, what is loaded is the
    // previous workspace's, and says nothing about whether this one's `w` can be selected.
    selectionSettled: resetWorkspaceId === id && workpiecesReady && metadata !== null &&
      (isUseOnly || chatListReady),
    replaceSearch: changes => {
      // Writing the selected gadget's `w` is not arriving with it, so it mustn't reopen a pane the
      // user closed.
      if (changes.w !== undefined) openedWorkpieceParamRef.current = changes.w
      navigate({
        to: '/workspace/$id',
        params: { id: id! },
        search: (prev: Record<string, unknown>) => ({ ...prev, ...changes }),
        // Keeps #fullscreen.
        hash: true,
        replace: true,
      })
    },
  })
  const singlePane = useSyncExternalStore(subscribeToSinglePaneLayout, isSinglePaneLayout, () => false)
  const {
    uiFocus: gadgetFocus, paneFocus: gadgetPaneFocus, latestOfferId: gadgetLatestOffer, onFocusOpened,
    onWorkpieceSelected, onWorkspaceChange: forgetPaneFocus,
  } = usePaneFocus({
    uiFocus: focusUrl,
    gadget: selectedGadgetSummary,
    pane: !showFullEditor ? null : showingActivity || showingPreview ? 'activity' : 'workpiece',
    singlePane,
  })
  // A connection's preview is drawn in a gadget's place and is offered as one: by its connection,
  // which is what the agent knows.
  const previewFocus = usePreviewFocus(id)
  const previewPane = usePaneFocus({
    uiFocus: connectionPreview ? previewFocus.focusOf(connectionPreview) : undefined,
    gadget: connectionPreview ? {
      id: connectionPreview.gatekeeperId,
      title: connectionPreview.connectionTitle ?? connectionPreview.title,
    } : undefined,
    pane: !showFullEditor ? null : showingPreview ? 'workpiece' : 'activity',
    singlePane,
    picks: true,
    // The item, named as the preview is: by the item's name, or by its connection's once a sent
    // message's chip reopens it.
    item: connectionPreview ? itemFocusOf(connectionPreview) : undefined,
  })
  const forgetPreviewFocus = previewPane.onWorkspaceChange
  const paneFocus = previewPane.paneFocus ?? gadgetPaneFocus
  // A message sent turns down the offers either pane has made, whether one is shown or not.
  const latestFocusOffer = Math.max(gadgetLatestOffer, previewPane.latestOfferId)

  const openActivity = useCallback((initialView: ActivityView) => {
    setWorkspaceTransitionEnabled(true)
    setClosingPane(null)
    if (workspaceView?.mode !== 'activity') activityReturnViewRef.current = workspaceView
    setActivityView(initialView)
    setWorkspaceView({ mode: 'activity', appId: selectedWorkpieceIdRef.current ?? undefined })
  }, [workspaceView])

  // Only ever the user's own opening (a tab, a card, a sent message's chip), which the turn's
  // following of the agent must not undo, as with picking a gadget. Set while no turn runs, it is
  // cleared as the next one starts.
  const openConnectionPreview = useCallback((preview: ConnectionPreview) => {
    userPickedWorkpieceThisTurnRef.current = true
    setWorkspaceTransitionEnabled(true)
    setClosingPane(null)
    activityReturnViewRef.current = null
    setConnectionPreview(preview)
    setWorkspaceView({
      mode: 'preview', preview, chatId: shownChatId, appId: selectedWorkpieceIdRef.current ?? undefined,
    })
  }, [shownChatId])
  // The user's own opening of a preview asks for its focus again, as picking a gadget does.
  const offerPreviewFocus = previewPane.onWorkpieceSelected
  const pickConnectionPreview = useCallback((preview: ConnectionPreview) => {
    openConnectionPreview(preview)
    offerPreviewFocus()
  }, [openConnectionPreview, offerPreviewFocus])

  // One asking for each stay in a workspace, where a connection's number means one connection. The
  // vendors, for the icons, are the session's, which the chat lists too.
  const offersPreview = useMemo(
    () => previewOffers(() => loadGatekeeperVendors(authenticatedApi)), [authenticatedApi, id])
  // A connection gone from a workspace is offered no more there, and takes its preview with it, in
  // the pane or behind the chat. Read at call time: a deletion started under one preview may finish
  // under another, or once the editor shows another workspace, which numbers its connections afresh.
  const connectionGoneRef = useRef<(workspaceId: string | undefined, gatekeeperId: WorkpieceId) => void>(() => {})
  connectionGoneRef.current = (workspaceId, gatekeeperId) => {
    if (workspaceId !== id) return
    offersPreview.deleted(gatekeeperId)
    refreshChatPreviews()
    const returnView = activityReturnViewRef.current
    if (returnView?.mode === 'preview' && returnView.preview.gatekeeperId === gatekeeperId) {
      activityReturnViewRef.current = null
    }
    if (connectionPreview?.gatekeeperId !== gatekeeperId) return
    if (showingPreview) closeWorkspacePane()
    setConnectionPreview(null)
  }
  // Its connection went with the draft.
  useDiscardedConnectionPreview(overseerStub, discarded => connectionGoneRef.current(id, discarded))

  // Of the chat shown, whose transcript offers them, even a spawned agent's over the working chat.
  const pendingPreviews = usePendingConnectionPreviews(overseerStub, offersPreview, shownChatId)
  const {
    previews: chatPreviews, whole: wholeChatPreviews, refresh: refreshChatPreviews, ask: askChatPreviews,
  } = useChatConnectionPreviews(overseerStub, shownChatId, offersPreview, pendingPreviews)
  // The previews the pane's tabs list: the chat's, and the one open if it is not among them (one a
  // sent message's chip opened, say).
  const tabPreviews: readonly ChatConnectionPreview[] =
    panePreview && !chatPreviews.some(({ preview }) => previewKey(preview) === previewKey(panePreview))
      ? [...chatPreviews, { preview: panePreview, hasPending: false }]
      : chatPreviews
  const showOutputRail = layoutModeReady && (hasAnyApps || chatPreviews.length > 0) && !showFullEditor
  const outputRailWidth = showOutputRail ? workpieceRailWidth : 0

  const closeWorkspacePane = useCallback(() => {
    if (showingPreview) {
      setWorkspaceVisibility('closed')
      setClosingPane('preview')
      return
    }
    if (!showingActivity) {
      setWorkspaceVisibility('closed')
      return
    }
    setWorkspaceTransitionEnabled(true)
    const saved = activityReturnViewRef.current
    // A preview of a chat since left is not returned to: leaving the chat let go of it.
    const returnView = saved?.mode === 'preview' && connectionPreview === null
      ? closedWorkspaceView(saved.appId ?? null) : saved
    const returnShowsPane = returnView?.mode === 'preview' || (hasVisibleWorkpieces && (returnView?.mode === 'app'
      || (returnView === null && !simpleMode)))
    setClosingPane(returnShowsPane ? null : 'activity')
    setWorkspaceView(returnView)
    activityReturnViewRef.current = null
  }, [showingPreview, showingActivity, setWorkspaceVisibility, hasVisibleWorkpieces, simpleMode, connectionPreview])

  // Ignore the initial listing, then open apps created by the active chat.
  useEffect(() => {
    if (!workpiecesReady) return

    if (knownWorkpieceIdsRef.current === null) {
      knownWorkpieceIdsRef.current = new Set(allGadgets.map(app => app.id))
      return
    }

    const known = knownWorkpieceIdsRef.current
    const newlyCreated = allGadgets.filter(app => !known.has(app.id))
    for (const app of newlyCreated) known.add(app.id)

    const target = newlyCreated.findLast(app =>
      app.chatId !== undefined && app.chatId === workingChatId)
    if (!target) return

    setActiveTab('app')
    setWorkspaceVisibility('open', target.id)
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => withWorkpiece(prev, target.id),
      replace: true,
    })
  }, [workpiecesReady, allGadgets, workingChatId, setWorkspaceVisibility, navigate, id])

  useEffect(() => {
    const handleResize = () => {
      setChatWidth(width => clampChatWidth(width))
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // ── chat count / auto-switch ─────────────────────────────────────────────────
  const handleChatCountChange = useCallback((count: number, chatZeroExists: boolean) => {
    setChatCount(count)
    setHasChatZero(chatZeroExists)
  }, [])

  // The tab auto-switch exists only to show a user building their first gadget what the agent is
  // doing: while the app tab shows the "No gadget UI yet" placeholder, the turn's edits are shown
  // in the code tab, and the end of the turn returns to the app. It never navigates away from a
  // gadget that has a UI, and any tab choice by the user ends it for the turn.
  const turnOutputRef = useRef<{
    chatId: number
    wroteFile: boolean
    showedCode: boolean
    userSelectedTab: boolean
  } | null>(null)
  const activeTabRef = useRef(activeTab)
  activeTabRef.current = activeTab
  const appShowsNoUiRef = useRef(false)

  // Called both when the agent writes and when the placeholder appears, since a freshly created
  // gadget's first UI load can finish after the agent has started writing.
  const showCodeIfNoUi = useCallback(() => {
    const output = turnOutputRef.current
    if (!output?.wroteFile || output.userSelectedTab) return
    if (output.chatId !== paneChatIdRef.current) return
    if (activeTabRef.current !== 'app' || !appShowsNoUiRef.current) return
    output.showedCode = true
    setActiveTab('code')
  }, [])

  const handleNoUiChange = useCallback((showsNoUi: boolean) => {
    appShowsNoUiRef.current = showsNoUi
    if (showsNoUi) showCodeIfNoUi()
  }, [showCodeIfNoUi])

  const handleAgentActiveChange = useCallback((chatId: number | null, isActive: boolean) => {
    if (chatId !== paneChatIdRef.current) return
    setAgentActivity({chatId, active: isActive})
    if (chatId === null) {
      turnOutputRef.current = null
      return
    }
    if (isActive) {
      turnOutputRef.current = {
        chatId,
        wroteFile: false,
        showedCode: false,
        userSelectedTab: false,
      }
      return
    }

    let output = turnOutputRef.current
    turnOutputRef.current = null
    if (!output || output.chatId !== chatId || output.userSelectedTab) return
    if (output.showedCode) setActiveTab('app')
  }, [])

  const handleStreamingActiveFileChange = useCallback(
      (chatId: number, file: ActiveFileTarget | null | undefined) => {
    if (file && chatId === paneChatIdRef.current) {
      let output = turnOutputRef.current
      if (!output || output.chatId !== chatId) {
        output = {chatId, wroteFile: false, showedCode: false, userSelectedTab: false}
        turnOutputRef.current = output
      }
      output.wroteFile = true
      showCodeIfNoUi()
    }
    setStreamingActiveFileState({chatId, file})
  }, [showCodeIfNoUi])

  const handleTabSelect = useCallback((tab: RightTab) => {
    let output = turnOutputRef.current
    if (output?.chatId === paneChatIdRef.current) output.userSelectedTab = true
    setActiveTab(tab)
  }, [])

  // A gadget awaiting confirmation of its deletion, tagged with its workspace. The editor stays
  // mounted when Back or a toast's "Open task" moves it to another workspace, whose gadgets reuse
  // the same ids, so a confirmation must not follow it there; the reset below drops it.
  const [gadgetToDelete, setGadgetToDelete] =
    useState<{ workspaceId: string, gadget: GadgetSummary } | null>(null)

  useEffect(() => {
    setChatChanges(undefined)
    setChatsWithChanges([])
    setLiveRows(undefined)
    setStreamingActiveFileState(null)
    setHasCode(null)
    setChatCount(null)
    setHasChatZero(false)
    setAnyChatProposedWorkpieces([])
    setSelectedChatProposedWorkpieces([])
    setSelectedChatForked(false)
    setWorkspaceView(getStoredWorkspaceView(id))
    selectedWorkpieceIdRef.current = null
    setConnectionPreview(null)
    openedWorkpieceParamRef.current = null
    activityReturnViewRef.current = null
    setClosingPane(null)
    setWorkspaceTransitionEnabled(false)
    setWorkpieces(new Map())
    setWorkpiecesReady(false)
    knownWorkpieceIdsRef.current = null
    turnOutputRef.current = null
    setUserNavigatedToList(false)
    setGadgetToDelete(null)
    forgetPaneFocus()
    forgetPreviewFocus()
    setResetWorkspaceId(id)
  }, [id, forgetPaneFocus, forgetPreviewFocus])

  // ?showChat (a notification's "Open task") asks to see the chat, not merely select it: full-screen
  // preview covers it, and on a phone so does the pane. Declared after the reset above, so arriving
  // from another workspace beats its stored view; dropped once honoured, so the next request for
  // the same chat works too.
  useEffect(() => {
    if (!showChatParam) return
    exitGadgetFullscreen()
    if (isSinglePaneLayout()) setWorkspaceVisibility('closed')
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => ({ ...prev, showChat: undefined }),
      replace: true,
    })
  }, [showChatParam, id, navigate, setWorkspaceVisibility, exitGadgetFullscreen])

  // Notifications and read receipts apply only to the chat on screen, not one covered by a
  // full-screen preview or, on a phone, by the workspace pane.
  useEffect(() => {
    if (!chatRendered || isGadgetFullscreen || shownChatId === null) return
    const chat = { workspaceId: id!, chatId: shownChatId }
    return reportVisibleChat(() => showFullEditor && isSinglePaneLayout() ? null : chat)
  }, [chatRendered, isGadgetFullscreen, shownChatId, id, showFullEditor])

  // ── the workspace's chats ────────────────────────────────────────────────────
  const [chatTokens] = useState(() => new ChatTokenIndex())
  // Whether each of the workspace's chats is a spawned agent's, once ChatInterface has listed
  // them. Read through the ref, which is current at once: a gadget opening a spawned agent's chat
  // can find its token in the same report that first lists the chat, and must then open it as
  // one. The key only re-runs what depends on the kinds.
  const spawnedByChatIdRef = useRef<ReadonlyMap<number, boolean> | null>(null)
  const [chatKindsKey, setChatKindsKey] = useState<string | null>(null)
  const handleChatListChange = useCallback((chats: readonly AiChatMetadata[]) => {
    const spawnedByChatId = new Map(chats.map(chat => [chat.id, !!chat.spawnerName] as const))
    spawnedByChatIdRef.current = spawnedByChatId
    setChatKindsKey([...spawnedByChatId].map(([chatId, spawned]) => `${chatId}${spawned ? 's' : ''}`)
      .toSorted().join())
    chatTokens.update(new Map(chats.flatMap(chat =>
      chat.chatToken === undefined ? [] : [[chat.chatToken, chat.id] as const])))
  }, [chatTokens])
  const isSpawnedChat = (chatId: number) => spawnedByChatIdRef.current?.get(chatId) === true
  // Forgotten on leaving the workspace, before the next one's ChatInterface reports its own.
  useEffect(() => () => {
    spawnedByChatIdRef.current = null
    setChatKindsKey(null)
  }, [id])

  // Links name every chat as `chat` (a notification's, say), so once the chats are known, move a
  // spawned agent's chat to `agent`, over no working chat, and a chat that isn't one back to
  // `chat`. An `agent` naming no chat is dropped, and so is a working chat deleted under one (the
  // chat pane leaves only a deleted chat it shows). A chat too new to be listed can't be the
  // working chat under an agent's, since opening it closes the agent's.
  useEffect(() => {
    const spawnedByChatId = spawnedByChatIdRef.current
    if (spawnedByChatId === null) return
    let chat = urlChatId
    let agent = agentChatId
    if (chat !== null && spawnedByChatId.get(chat) === true) {
      agent = chat
      chat = null
    } else if (agent !== null && spawnedByChatId.get(agent) !== true) {
      if (spawnedByChatId.has(agent)) chat = agent
      agent = null
    } else if (agent !== null && chat !== null && !spawnedByChatId.has(chat)) {
      chat = null
    }
    if (chat === urlChatId && agent === agentChatId) return
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => ({
        ...prev, chat: chat ?? undefined, agent: agent ?? undefined,
      }),
      replace: true,
    })
  }, [chatKindsKey, urlChatId, agentChatId, navigate, id])

  // ── navigation helper ────────────────────────────────────────────────────────
  // A spawned agent's chat opens over the working chat, which the gadget pane goes on showing,
  // and Back from it returns there. Any other chat, or the list, replaces the working chat.
  const navigateToChat = useCallback(
    (chatId: number | null, options?: { replace?: boolean }) => {
      const overWorkingChat = chatId !== null ? isSpawnedChat(chatId) : agentChatId !== null
      if (!overWorkingChat) setUserNavigatedToList(chatId === null)
      const nextWorkingChatId = overWorkingChat ? workingChatId : chatId
      const nextAgentChatId = overWorkingChat ? chatId : null
      // Draft apps can only be previewed from their creating conversation; worktrees are theirs
      // for life.
      const pendingChatId = selectedWorkpieceSummary?.chatId
      const leavingPendingApp = pendingChatId !== undefined &&
        pendingChatId !== nextWorkingChatId && pendingChatId !== nextAgentChatId
      if (leavingPendingApp) {
        setWorkspaceTransitionEnabled(true)
        if (workspaceView?.mode === 'activity') {
          activityReturnViewRef.current = { mode: 'chat' }
        } else {
          setWorkspaceView({ mode: 'chat' })
        }
      }
      navigate({
        to: '/workspace/$id',
        params: { id: id! },
        // Keep committed selections, but clear draft selections outside their branch.
        search: (prev: Record<string, unknown>) => ({
          ...withWorkpiece(prev, leavingPendingApp
            ? undefined
            : typeof prev.w === 'number' ? prev.w : undefined),
          chat: overWorkingChat
            ? typeof prev.chat === 'number' ? prev.chat : undefined
            : chatId ?? undefined,
          agent: nextAgentChatId ?? undefined,
        }),
        replace: options?.replace,
      })
    },
    // oxlint-disable-next-line exhaustive-deps -- isSpawnedChat reads a ref.
    [id, navigate, selectedWorkpieceSummary?.chatId, workspaceView?.mode, agentChatId, workingChatId]
  )

  // ── chats a gadget asks to show (GadgetHost.openAgentChat) ──────────────────
  // A gadget may navigate the user only while it is what the user sees: the pane is open on the
  // app tab, or the gadget is full screen. The gadget stays mounted behind the chat list, Activity
  // and the other tabs, and there `isVisible` alone would still let it.
  // Whether the selected gadget's pane is shown at all, whichever of its tabs is open: a gadget
  // closed back to the chat keeps its id, so the editor can reopen it.
  const gadgetPaneShown = isGadgetFullscreen || (showFullEditor && paneShowsWorkpiece)
  const shownGadget = {
    workspaceId: id,
    gadgetId: selectedGadgetId,
    onScreen: activeTab === 'app' && gadgetPaneShown,
  }
  const shownGadgetRef = useRef(shownGadget)
  shownGadgetRef.current = shownGadget
  const showChat = (chatId: number) => {
    exitGadgetFullscreen()
    navigateToChat(chatId)
    if (isSinglePaneLayout()) setWorkspaceVisibility('closed')
  }
  const showChatRef = useRef(showChat)
  showChatRef.current = showChat
  const handleOpenAgentChat = async (chatToken: string, signal: AbortSignal) => {
    const requestedBy = shownGadgetRef.current
    if (!requestedBy.onScreen) return
    const chatId = await chatTokens.find(chatToken, signal)
    // The wait may outlast the view that asked, so the request stands only if its frame's session
    // is still open (the editor may even have unmounted, leaving shownGadgetRef as it was) and that
    // is still the gadget on screen.
    const shown = shownGadgetRef.current
    if (chatId === undefined || signal.aborted || !shown.onScreen ||
        shown.workspaceId !== requestedBy.workspaceId || shown.gadgetId !== requestedBy.gadgetId) {
      return
    }
    showChatRef.current(chatId)
  }

  // ── keep single-chat routing aligned with the current mode ──────────────────
  // Keep the URL aligned with simple mode's implied chat-0 selection.
  useEffect(() => {
    if (!layoutModeReady) return

    if (simpleMode) {
      if (urlChatId === 0) {
        navigate({
          to: '/workspace/$id',
          params: { id: id! },
          search: (prev: Record<string, unknown>) => ({ ...prev, chat: undefined }),
          replace: true,
        })
      }
      return
    }

    if (pinInitialChatSelection && urlChatId === null) {
      navigateToChat(0, { replace: true })
    }
  }, [layoutModeReady, simpleMode, pinInitialChatSelection, urlChatId, navigateToChat, navigate, id])

  // ── resize handle ─────────────────────────────────────────────────────────────
  //
  // Pointer capture keeps resizing reliable when dragging across the gadget iframe.
  const handleResizePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!showFullEditor) return
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      setIsResizing(true)
    },
    [showFullEditor],
  )
  const handleResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
      setChatWidth(clampChatWidth(e.clientX))
    },
    [],
  )
  const handleResizePointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
      const width = e.type === 'pointercancel'
        ? chatWidthRef.current
        : clampChatWidth(e.clientX)
      setChatWidth(width)
      persistChatWidth(width)
      setIsResizing(false)
    },
    [persistChatWidth],
  )

  useEffect(() => {
    if (!isResizing) return
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    return () => {
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
  }, [isResizing])

  // ── workpiece list subscription ───────────────────────────────────────────────
  useEffect(() => {
    if (!overseer) return
    let sub: RpcStub<{}> | null = null
    let cancelled = false
    const subscriber = new WorkpiecesSubscriberImpl(
      update => setWorkpieces(update),
      initial => {
        setWorkpieces(initial)
        setWorkpiecesReady(true)
      },
    )
    overseer.stub
      .subscribeToWorkpieces(subscriber)
      .then(s => {
        if (cancelled) { s[Symbol.dispose](); return }
        sub = s
      })
      .catch(err => console.error('Failed to subscribe to workpieces:', err))
    return () => {
      cancelled = true
      subscriber.cancel()
      sub?.[Symbol.dispose]()
    }
  }, [overseer])

  // ── selected gadget stub ────────────────────────────────────────────────────────
  // Open a GadgetClient for the selected workpiece when it is a gadget. (A worktree has no
  // GadgetClient -- getGadget() would throw -- so `selectedGadgetId` is null for one.) Waits for
  // metadata, whose role decides how:
  //
  // - Opening the workspace verified everyone but use-only collaborators, so getGadget()
  //   pipelines on the overseer stub, which is usable immediately with no extra round trip.
  // - A use-only collaborator is verified as each gadget opens, so its account prompts (and
  //   repairs of failed choices) are routed to the picker, and its UI mounts only once admission
  //   succeeds: the bundle timeout must not include time spent choosing accounts. A refusal is
  //   kept per gadget, since failing one leaves the others open. Re-admitting the gadget on screen
  //   (after a reconnect) leaves its UI mounted until the new stub arrives; anything else that
  //   holds a stub disposed below is cleared, so no UI can mount on one.
  // - A use-only collaborator given only a gadget's snapshot opens that static snapshot, which
  //   verifies nothing, so it can't be refused for their accounts; nothing offers the live gadget.
  //   One given the gadget itself always opens it live, as above, and never its snapshot.
  //   While the deployment forbids snapshots, the server refuses one, and the failure says why; the
  //   server is asked each time, so Try again opens it once an admin allows snapshots again.
  const [gadgetOpenFailure, setGadgetOpenFailure] =
    useState<{ id: WorkpieceId; message: string } | null>(null)
  const [gadgetOpenAttempt, setGadgetOpenAttempt] = useState(0)
  const metadataLoaded = metadata !== null
  useEffect(() => {
    if (!overseer || !metadataLoaded || selectedGadgetId === null) {
      setGadget(null)
      return
    }
    if (!isUseOnly) {
      const stub = overseer.stub.getGadget(selectedGadgetId)
      setGadget({ id: selectedGadgetId, kind: 'live', stub })
      return () => {
        stub[Symbol.dispose]()
        // The next run sets its stub in the same effect flush, so this never unmounts a builder's
        // UI; it keeps the admission below from retaining this stub if the role narrows.
        setGadget(null)
      }
    }

    const abort = new AbortController()
    // Until the gadget reopens, the one on screen stays (as after a reconnect).
    setGadget(previous => previous?.id === selectedGadgetId ? previous : null)
    setGadgetOpenFailure(null)
    const fail = (caught: unknown) => {
      if (abort.signal.aborted) return
      setGadget(null)
      setGadgetOpenFailure({
        id: selectedGadgetId,
        message: getSnapshotSharingErrorCode(caught) === SNAPSHOT_SHARING_ERROR_CODES.disabled
          ? 'Viewing gadget snapshots is turned off on this deployment.'
          : observerOpenFailureMessage(caught, 'gadget') ?? 'This gadget couldn’t be opened.',
      })
    }

    const releases: (() => void)[] = []
    const openSnapshot = () => {
      const opening = overseer.stub.getGadgetSnapshot(selectedGadgetId)
      let stub: RpcStub<GadgetSnapshotClient> | null = null
      Promise.all([opening, opening.getRefreshedAt()]).then(([opened, refreshedAt]) => {
        // Kept through a duplicate, which outlives disposing what the open resolved to.
        if (!abort.signal.aborted) {
          stub = opened.dup()
          setGadget({ id: selectedGadgetId, kind: 'snapshot', stub, refreshedAt })
        }
        opened[Symbol.dispose]()
      }, fail)
      releases.push(() => {
        opening[Symbol.dispose]()
        stub?.[Symbol.dispose]()
      })
    }
    const admitLive = () => {
      const configureObservers = createObserverConfigCallback(abort.signal, 'gadget')
      const admission = overseer.stub.getGadget(selectedGadgetId, configureObservers)
      let stub: RpcStub<GadgetClient> | null = null
      admission.then(
        opened => {
          // Kept through a duplicate, which outlives disposing what the admission resolved to.
          if (!abort.signal.aborted) {
            stub = opened.dup()
            setGadget({ id: selectedGadgetId, kind: 'live', stub })
          }
          opened[Symbol.dispose]()
        },
        fail,
      )
      releases.push(() => {
        admission[Symbol.dispose]()
        stub?.[Symbol.dispose]()
        configureObservers[Symbol.dispose]()
      })
    }

    // Asked on every open, since a share can change between the gadget and a view of it (a removal,
    // then a new share) while the collaborator holds the workspace open.
    overseer.stub.isViewOnly(selectedGadgetId).then(viewOnly => {
      if (abort.signal.aborted) return
      if (viewOnly) openSnapshot()
      else admitLive()
    }, fail)
    return () => {
      abort.abort()
      for (const release of releases) release()
    }
  }, [overseer, metadataLoaded, selectedGadgetId, isUseOnly, createObserverConfigCallback, gadgetOpenAttempt])

  const refreshSnapshot = async () => {
    if (selectedGadget?.kind !== 'snapshot') return
    const snapshot = selectedGadget
    const refreshedAt = await snapshot.stub.refresh()
    setGadget(current => current === snapshot ? { ...snapshot, refreshedAt } : current)
  }

  // ── follow the agent across gadgets ─────────────────────────────────────────────
  // When the agent starts editing a gadget other than the selected one, switch the picker to it,
  // unless the user picked a workpiece themselves during this turn. A worktree is followed only
  // while the pane already shows a workpiece: selecting via `?w=` opens the pane, and a worktree
  // is never opened automatically.
  const userPickedWorkpieceThisTurnRef = useRef(false)
  useEffect(() => {
    userPickedWorkpieceThisTurnRef.current = false
  }, [isAgentActive])

  useEffect(() => {
    const target = streamingActiveFile
    if (target == null || target.workpieceId === selectedWorkpieceId) return
    if (userPickedWorkpieceThisTurnRef.current) return
    const targetSummary = visibleWorkpieces.find(g => g.id === target.workpieceId)
    if (!targetSummary) return
    if (targetSummary.type === 'worktree' && (!showFullEditor || !paneShowsWorkpiece)) return
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => withWorkpiece(prev, target.workpieceId),
      replace: true,
    })
  }, [streamingActiveFile, selectedWorkpieceId, visibleWorkpieces, showFullEditor, paneShowsWorkpiece,
      navigate, id])

  // ── workpiece picker handlers ───────────────────────────────────────────────────
  // Opens `tab`, by default the workpiece's app, or a worktree's code since that is all it has.
  const openWorkpiece = useCallback((workpieceId: WorkpieceId, tab?: RightTab) => {
    if (isAgentActive) userPickedWorkpieceThisTurnRef.current = true
    const picked = workpieces.get(workpieceId)
    // Picking a workpiece is a deliberate move to its view, so the turn must not pull the tab
    // back.
    handleTabSelect(tab ?? (picked?.type === 'worktree' ? 'code' : 'app'))
    setWorkspaceVisibility('open', workpieceId)
    // Picking the gadget is a return to it, so the composer offers it again. A deleted one's card
    // leaves another selected, which the user hasn't picked.
    if (picked) onWorkpieceSelected()
    const pendingChatId = picked?.chatId
    // A spawned agent's worktree opens its chat over the working chat, as navigateToChat does.
    const ownerIsAgent = pendingChatId !== undefined && isSpawnedChat(pendingChatId)
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      // Selecting a draft also returns to its creating conversation.
      search: (prev: Record<string, unknown>) => ({
        ...withWorkpiece(prev, workpieceId),
        chat: (ownerIsAgent ? undefined : pendingChatId) ??
          (typeof prev.chat === 'number' ? prev.chat : undefined),
        agent: ownerIsAgent ? pendingChatId
          : pendingChatId === undefined && typeof prev.agent === 'number' ? prev.agent
          : undefined,
      }),
    })
  }, [id, navigate, isAgentActive, setWorkspaceVisibility, workpieces, handleTabSelect, onWorkpieceSelected])
  const handleSelectWorkpiece = useCallback(
    (workpieceId: WorkpieceId) => openWorkpiece(workpieceId), [openWorkpiece])
  const handleOpenWorkpieceCode = useCallback(
    (workpieceId: WorkpieceId) => openWorkpiece(workpieceId, 'code'), [openWorkpiece])
  const workpieceOf = useCallback(
    (workpieceId: WorkpieceId) => workpieces.get(workpieceId), [workpieces])

  // The workspace and chat shown, for an answer that comes after either may have changed.
  const workspaceRef = useRef(id)
  workspaceRef.current = id
  const shownChatIdRef = useRef(shownChatId)
  shownChatIdRef.current = shownChatId
  // How many focus chips have been opened, for an answer that comes after a later one was.
  const focusOpens = useRef(0)

  // The preview a sent message's focus chip was on, at its spot.
  const openPreviewFocus = async (focus: TitledFocus) => {
    // Not reached yet, which is not the preview gone.
    if (!overseerStub) return
    const opened = focusOpens.current
    // What the chat shows (with changes waiting among it) opens as its picker opens it, without
    // waiting on what its connection offers.
    const shown = chatPreviews.map(({ preview }) => preview)
    const preview = await previewAt(
      focus, connectionPreview ? [connectionPreview, ...shown] : shown,
      () => offersPreview(overseerStub, { gatekeeperId: focus.gadgetId }),
    ).catch(() => undefined)
    // The answer is of the workspace asked, and another numbers its connections from the same
    // start; the preview reads the chat's branch, whose chip it was; and the pane is the last chip's to send.
    if (workspaceRef.current !== id || shownChatIdRef.current !== shownChatId || focusOpens.current !== opened) return
    if (!preview) {
      toasts.add({ title: 'That is no longer available', variant: 'info' })
      return
    }
    openConnectionPreview(preview)
    if (focus.spot) previewFocus.send(preview, focus.spot.anchor)
    previewPane.onFocusOpened(focus)
  }

  // A sent message's focus chip. The gadget may since have been deleted, or be a draft this chat
  // can't show, and then there is nothing to open. Anything else it names is a connection.
  const handleOpenFocus = (focus: TitledFocus) => {
    focusOpens.current++
    if (!visibleGadgets.some(g => g.id === focus.gadgetId)) {
      void openPreviewFocus(focus)
      return
    }
    if (isAgentActive) userPickedWorkpieceThisTurnRef.current = true
    handleTabSelect('app')
    setWorkspaceVisibility('open', focus.gadgetId)
    onFocusOpened(focus)
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => focus.spot
        ? { ...prev, w: focus.gadgetId, at: focus.spot.anchor }
        : withWorkpiece(prev, focus.gadgetId),
    })
  }

  const handleRenameWorkpiece = useCallback(async (workpieceId: WorkpieceId, title: string) => {
    if (!overseer) return
    // The subscription delivers the updated summary, so no local state change is needed.
    const target = overseer.stub.getGadget(workpieceId)
    try {
      await target.setTitle(title)
    } catch {
      toasts.add({ title: 'Failed to rename gadget', variant: 'error' })
    } finally {
      target[Symbol.dispose]()
    }
  }, [overseer, toasts])

  // ── gadget deletion ─────────────────────────────────────────────────────────────
  const requestGadgetDeletion = (target: GadgetSummary) => {
    if (id) setGadgetToDelete({ workspaceId: id, gadget: target })
  }

  // The subscription drops the deleted gadget, and the selection falls back past it on its own.
  const handleDeleteGadget = async (workpieceId: WorkpieceId) => {
    if (!overseer) return false
    const target = overseer.stub.getGadget(workpieceId)
    try {
      await target.remove()
      return true
    } catch (err) {
      console.error('Failed to delete gadget:', err)
      toasts.add({ title: 'Failed to delete gadget', variant: 'error' })
      return false
    } finally {
      target[Symbol.dispose]()
    }
  }

  // ── console log subscription ──────────────────────────────────────────────────
  useEffect(() => {
    if (!overseer) return
    let sub: RpcStub<{}> | null = null
    let cancelled = false
    overseer.stub
      .subscribeToConsoleLogs(consoleLogSubscriberRef.current)
      .then(s => {
        if (cancelled) { s[Symbol.dispose](); return }
        sub = s
      })
      .catch(err => console.error('Failed to subscribe to console logs:', err))
    return () => { cancelled = true; sub?.[Symbol.dispose]() }
  }, [overseer])

  // ── reload UI when preview branch/code changes ────────────────────────────────
  useEffect(() => {
    // Every loaded chat has a code snapshot, even when it has no proposed changes. Only a chat
    // that actually owns the preview should invalidate the iframe; chatId changes themselves
    // remount GadgetUISession when entering or leaving a preview.
    if (previewChatId !== undefined && chatChanges?.chatId === previewChatId) {
      setUiReloadTrigger(t => t + 1)
    }
  }, [previewChatId, chatChanges])

  // ── user info ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    authenticatedApi.whoami().then(setUserInfo).catch(() => {})
  }, [authenticatedApi])

  // ── notification mute ─────────────────────────────────────────────────────────
  // The user's mute of this workspace lives on the workspace's record in their own list, which the
  // Overseer's metadata doesn't carry. Tagged with its workspace because a toast's "Open task" or
  // the browser's Back navigates between workspaces without remounting the editor.
  const [workspaceMute, setWorkspaceMute] =
    useState<{ workspaceId: string, mute?: NotificationMute }>()
  useEffect(() => {
    if (!id) return
    let cancelled = false
    authenticatedApi.listWorkspaces().then(gadgets => {
      if (cancelled) return
      setWorkspaceMute({
        workspaceId: id,
        mute: gadgets.find(workspace => workspace.id === id)?.notificationMute,
      })
    }, err => logRpcFailure('Failed to load workspace notification mute:', err))
    return () => { cancelled = true }
  }, [authenticatedApi, id])

  // ── title save/cancel ─────────────────────────────────────────────────────────
  const titleSaveInFlight = useRef(false)
  const handleSaveTitle = async () => {
    if (!overseer || !titleInput.trim()) return
    if (titleSaveInFlight.current) return
    titleSaveInFlight.current = true
    try {
      await overseer.stub.setTitle(titleInput.trim())
      updateTitle(titleInput.trim())
      setIsEditingTitle(false)
    } catch { toasts.add({ title: 'Failed to update title', variant: 'error' }) }
    finally { titleSaveInFlight.current = false }
  }
  const handleCancelEdit = () => {
    setTitleInput(metadata?.title || '')
    setIsEditingTitle(false)
  }

  // ── back ──────────────────────────────────────────────────────────────────────
  const handleGoToWorkspaces = () => {
    navigate({ to: '/workspaces' })
  }

  // ── delete ────────────────────────────────────────────────────────────────────
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)

  const handleDeleteConfirm = async () => {
    if (!overseer) return
    setIsDeleting(true)
    try {
      await overseer.stub.deleteSelf()
      navigate({ to: '/' })
    } catch {
      toasts.add({ title: 'Failed to delete workspace', variant: 'error' })
      setIsDeleting(false)
      setDeleteDialogOpen(false)
    }
  }

  // ── shared height tokens ──────────────────────────────────────────────────────
  const TOPBAR_H = 56   // h-14 (matches home page Header)
  const TABBAR_H = 48   // h-12

  // Account prompts can arrive whenever something is opened: the workspace while it loads, or a
  // gadget once it has, for a collaborator given individual gadgets.
  const observerConfigModal = observerConfig && (
    <ObserverConfigModal
      needs={observerConfig.needs}
      authenticatedApi={authenticatedApi}
      onConfirm={observerConfig.resolve}
      onCancel={cancelObserverConfig}
      subject={observerConfig.subject}
    />
  )
  // Gone if it was deleted while shared, which closes its dialog.
  const sharedGadget = sharedGadgetId === null ? undefined : allGadgets.find(g => g.id === sharedGadgetId)

  // Where a report filed from this editor says its reporter was: one value, which the user menu
  // in the top bar and the phone menu's item both hand on. The chat is the one shown, a spawned
  // agent's when one is open over the working chat. A worktree is not a gadget, so with one open
  // the report names none.
  const reportAccess = reportWorkspaceAccess(metadata)
  const reportContext = useMemo<ReportFeedbackContext>(() => ({
    ...(id !== undefined && { workspace: { id, access: reportAccess, title: metadata?.title } }),
    ...(shownChatId !== null && { chatId: shownChatId }),
    // Only a gadget that is open beside the chat: one closed back to it is no longer what the
    // reporter is looking at.
    ...(selectedGadgetId !== null && gadgetPaneShown && { gadgetId: selectedGadgetId }),
  }), [id, reportAccess, metadata?.title, shownChatId, selectedGadgetId, gadgetPaneShown])

  // ── error / loading states ────────────────────────────────────────────────────
  if (error?.kind === 'open') {
    return (
      <WorkspaceOpenErrorPage
        kind={error.failure}
        onGoToWorkspaces={handleGoToWorkspaces}
        onRetry={retryOpen}
      />
    )
  }

  if (error?.kind === 'message') {
    return (
      <div className="flex min-h-full items-center justify-center flex-col gap-4 bg-kumo-base">
        {/* Observer-verification denials list one line per failed connection, so preserve newlines. */}
        <p className="text-sm text-kumo-danger whitespace-pre-line text-center max-w-lg">
          {error.message}
        </p>
        <div className="flex items-center gap-2">
          <WorkshopButton tone="secondary" onClick={handleGoToWorkspaces}>
            Go to workspaces
          </WorkshopButton>
          <WorkshopButton tone="primary" onClick={retryOpen}>
            Try again
          </WorkshopButton>
        </div>
      </div>
    )
  }

  if (workspaceLoading) {
    return (
      <div className="flex min-h-full items-center justify-center bg-kumo-base">
        <div className="flex flex-col items-center gap-3">
          <div className="w-8 h-8 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
          <p className="text-sm text-kumo-subtle">Loading workspace…</p>
        </div>
        {observerConfigModal}
      </div>
    )
  }

  // ── "use"-role collaborators get the minimal UI: top bar + gadget iframe only ──
  if (isUseOnly) {
    return (
      <>
        <GadgetUseView
          overseer={overseer.stub}
          gadget={selectedGadget?.stub ?? null}
          snapshot={selectedGadget?.kind === 'snapshot'
            ? { refreshedAt: selectedGadget.refreshedAt, onRefresh: refreshSnapshot }
            : null}
          selectedGadgetId={selectedGadgetId}
          gadgetFocus={gadgetFocus}
          gadgets={visibleGadgets}
          onSelectGadget={handleSelectWorkpiece}
          // A lost connection breaks the stub too; reconnecting reopens the gadget.
          gadgetOpenFailure={!showReconnecting && gadgetOpenFailure?.id === selectedGadgetId
            ? gadgetOpenFailure.message
            : null}
          onRetryGadget={() => setGadgetOpenAttempt(attempt => attempt + 1)}
          metadata={metadata}
          authenticatedApi={authenticatedApi}
          currentUserId={userInfo?.id ?? null}
        />
        {observerConfigModal}
      </>
    )
  }

  const openMobilePane = (tab: RightTab) => {
    handleTabSelect(tab)
    if (selectedWorkpieceId !== null) setWorkspaceVisibility('open', selectedWorkpieceId)
  }

  // The mobile bar's workpiece tab: a gadget's preview, or -- since a worktree has nothing to
  // preview -- its code. The "More" menu lights up for whatever else the pane is showing.
  const mobilePrimaryTab: RightTab = selectedWorkpieceSummary?.type === 'worktree' ? 'code' : 'app'
  const mobilePreviewActive = showFullEditor && paneShowsWorkpiece && activeTab === 'app'
  const mobilePrimaryActive = showFullEditor && paneShowsWorkpiece && activeTab === mobilePrimaryTab
  const mobileMoreActive = showFullEditor &&
    (panePreview !== null || (paneShowsWorkpiece && activeTab !== mobilePrimaryTab))
  // Whether the pane switches between several things: workpieces and the chat's previews alike.
  const paneSwitches = visibleWorkpieces.length + tabPreviews.length > 1

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-kumo-base">
      {/* ═══ TOP BAR ════════════════════════════════════════════════════════════ */}
      <div
        className="relative flex items-center justify-between px-4 sm:px-6 backdrop-blur-md border-b border-kumo-line flex-shrink-0 gap-3"
        style={{ height: TOPBAR_H, backgroundColor: 'color-mix(in srgb, var(--color-kumo-base) 80%, transparent)' }}
      >
        <TopBarNotice />
        {/* Left: logo / title */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Link
            to="/"
            aria-label="Home"
            className="flex-shrink-0 hover:opacity-80 transition-opacity"
          >
            <SiteLogo size={22}>
              <Hexagon size={22} className="text-kumo-brand" weight="bold" />
            </SiteLogo>
          </Link>

          <span className="text-kumo-inactive flex-shrink-0">/</span>

          {isEditingTitle ? (
            <div className="flex min-w-0 items-center gap-1">
              <WorkshopInput
                type="text"
                value={titleInput}
                onChange={e => setTitleInput(e.target.value)}
                onKeyDown={e => {
                  if (isImeComposing(e)) return
                  if (e.key === 'Enter') handleSaveTitle()
                  if (e.key === 'Escape') handleCancelEdit()
                }}
                autoFocus
                className="!h-9 w-[min(14rem,45vw)] bg-kumo-tint text-[16px] leading-5 font-medium md:!h-7 md:text-[14px]"
              />
              <WorkshopIconButton
                onClick={handleSaveTitle}
                disabled={!titleInput.trim()}
                className="!h-9 !w-9 hover:text-kumo-brand disabled:opacity-30 md:!h-7 md:!w-7"
                aria-label="Save workspace title"
              >
                <Check size={14} />
              </WorkshopIconButton>
              <WorkshopIconButton
                onClick={handleCancelEdit}
                className="!h-9 !w-9 md:!h-7 md:!w-7"
                aria-label="Cancel title edit"
              >
                <X size={14} />
              </WorkshopIconButton>
            </div>
          ) : (
            <div className="flex items-center gap-1 min-w-0">
              <span className="text-[14px] leading-5 font-medium tracking-[-0.25px] text-kumo-default truncate">
                {metadata.title}
              </span>
              <span className="hidden md:inline-flex">
                <WorkshopIconButton
                  onClick={() => setIsEditingTitle(true)}
                  className="!h-7 !w-7 flex-shrink-0"
                  title="Rename workspace"
                  aria-label="Rename workspace"
                >
                  <Pencil size={16} />
                </WorkshopIconButton>
              </span>
            </div>
          )}

          {metadata.owner && (
            <span className="hidden text-xs text-kumo-inactive sm:inline">
              by {metadata.owner.name}
            </span>
          )}
        </div>

        {/* Right: presence, cost, workspace, share, blueprints */}
        <div className="hidden flex-shrink-0 items-center gap-1 md:flex">
          <GadgetPresence
            overseer={overseer.stub}
            authenticatedApi={authenticatedApi}
            currentUserId={userInfo?.id ?? null}
          />

          {metadata.totalCost != null && (
            <span className="ml-3 mr-2 text-[12px] leading-4 font-normal tracking-[-0.2px] text-kumo-subtle">
              {formatHeaderCost(metadata.totalCost)}
            </span>
          )}

          <ActivityNotifications
            overseer={overseer.stub}
            onViewActivity={openActivity}
            restricted={metadata?.containsRestrictedData === true}
          />

          {showReconnecting && <ReconnectingChip />}

          <WorkshopIconButton
            onClick={() => openShareModal(null)}
            title="Invite to workspace"
            aria-label="Invite to workspace"
          >
            <UserPlus size={15} />
          </WorkshopIconButton>

          <DropdownMenu>
            <DropdownMenu.Trigger
              render={
                <WorkshopIconButton
                  disabled={!selectedGadgetStub}
                  title={blueprintUpdateAvailable ? 'Blueprints (update available)' : 'Blueprints'}
                  aria-label={blueprintUpdateAvailable ? 'Blueprints (update available)' : 'Blueprints'}
                  className="relative"
                >
                  <Blueprint size={16} />
                  {blueprintUpdateAvailable && (
                    <span
                      aria-hidden="true"
                      className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-kumo-brand"
                    />
                  )}
                </WorkshopIconButton>
              }
            />
            <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
              <DropdownMenu.Item onClick={() => setBlueprintModalOpen(true)} className={MENU_ITEM}>
                Publish as blueprint…
              </DropdownMenu.Item>
              {!builtFromScratch && (
                <DropdownMenu.Item
                  disabled={!canUpdateFromBlueprint}
                  onClick={() => setBlueprintUpdateDialogOpen(true)}
                  className={MENU_ITEM}
                >
                  <UpdateFromBlueprintLabel updateAvailable={blueprintUpdateAvailable} />
                </DropdownMenu.Item>
              )}
            </DropdownMenu.Content>
          </DropdownMenu>

          {!metadata.owner && (
            <WorkshopIconButton
              danger
              onClick={() => setDeleteDialogOpen(true)}
              title="Delete workspace"
              aria-label="Delete workspace"
            >
              <Trash size={16} />
            </WorkshopIconButton>
          )}

        </div>
        <div className="ml-1 flex shrink-0 items-center gap-2">
          {metadata.storageBytes !== undefined && (
            <WorkspaceStorageIndicator storageBytes={metadata.storageBytes} />
          )}
          <span className="md:hidden">{showReconnecting && <ReconnectingChip />}</span>
          {/* Desktop reaches Export from the gadget pane's tab bar, which is hidden on phones. */}
          <span className="md:hidden">
            <GadgetExportMenu
              gadget={selectedGadgetStub}
              gadgetTitle={selectedGadgetSummary?.title ?? 'Gadget'}
              chatId={previewChatId}
              saveScope={gadgetSaveScope}
            />
          </span>
          <ExpiredGatekeepersButton />
          <UserMenu report={reportContext} />
        </div>
      </div>

      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-kumo-line bg-kumo-base px-2 md:hidden">
        <button
          type="button"
          onClick={() => setWorkspaceVisibility('closed')}
          aria-current={!showFullEditor ? 'page' : undefined}
          className={`flex h-9 min-w-0 flex-1 items-center justify-center rounded-lg px-3 text-[14px] font-medium ${
            !showFullEditor ? 'bg-kumo-tint text-kumo-default' : 'text-kumo-subtle'
          }`}
        >
          Chat
        </button>
        <button
          type="button"
          onClick={() => openMobilePane(mobilePrimaryTab)}
          disabled={mobilePrimaryTab === 'app' ? !selectedGadgetStub : selectedWorkpieceSummary === undefined}
          aria-current={mobilePrimaryActive ? 'page' : undefined}
          className={`flex h-9 min-w-0 flex-1 items-center justify-center rounded-lg px-3 text-[14px] font-medium disabled:opacity-40 ${
            mobilePrimaryActive ? 'bg-kumo-tint text-kumo-default' : 'text-kumo-subtle'
          }`}
        >
          {mobilePrimaryTab === 'app' ? 'Preview' : 'Code'}
        </button>
        <button
          type="button"
          onClick={() => openActivity(pendingActionCount > 0 ? 'review' : 'history')}
          aria-current={paneShowsActivity ? 'page' : undefined}
          className={`relative flex h-9 min-w-0 flex-1 items-center justify-center rounded-lg px-3 text-[14px] font-medium ${
            paneShowsActivity ? 'bg-kumo-tint text-kumo-default' : 'text-kumo-subtle'
          }`}
        >
          Activity
          {pendingActionCount > 0 && (
            <span className="ml-1.5 h-1.5 w-1.5 rounded-full bg-kumo-brand" />
          )}
        </button>
        <DropdownMenu>
          <DropdownMenu.Trigger
            render={
              <button
                type="button"
                ref={mobileMenuButtonRef}
                aria-label="More workspace views and actions"
                className={`relative flex h-11 w-11 shrink-0 items-center justify-center rounded-lg ${
                  mobileMoreActive ? 'bg-kumo-tint text-kumo-default' : 'text-kumo-subtle'
                }`}
              >
                <DotsThree size={20} weight="bold" />
                {blueprintUpdateAvailable && (
                  <span
                    aria-hidden="true"
                    className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-kumo-brand"
                  />
                )}
              </button>
            }
          />
          <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
            {mobilePrimaryTab !== 'code' && (
              <DropdownMenu.Item
                disabled={selectedWorkpieceSummary === undefined}
                onClick={() => openMobilePane('code')}
                className={MENU_ITEM}
              >
                Code
              </DropdownMenu.Item>
            )}
            {selectedWorkpieceSummary?.type !== 'worktree' && (
              <DropdownMenu.Item
                disabled={!selectedGadgetStub}
                onClick={() => openMobilePane('connections')}
                className={MENU_ITEM}
              >
                Connections
              </DropdownMenu.Item>
            )}
            {(paneSwitches || tabPreviews.length > 0) && <DropdownMenu.Separator />}
            {paneSwitches && visibleWorkpieces.map(workpiece => {
              const current = !panePreview && workpiece.id === selectedWorkpieceId
              return (
                <DropdownMenu.Item
                  key={workpiece.id}
                  onClick={() => handleSelectWorkpiece(workpiece.id)}
                  aria-current={current ? 'true' : undefined}
                  className={`${MENU_ITEM} ${current ? 'font-medium' : ''}`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <WorkpieceGlyph summary={workpiece} className="flex-shrink-0 text-kumo-subtle" />
                    <span className="truncate">{workpiece.title}</span>
                  </span>
                </DropdownMenu.Item>
              )
            })}
            {/* Listed even when it is all the pane can show: on a phone there is no rail to open it from. */}
            {tabPreviews.map(({ preview, hasPending }) => {
              const current = panePreview !== null && previewKey(preview) === previewKey(panePreview)
              return (
                <DropdownMenu.Item
                  key={previewKey(preview)}
                  onClick={() => pickConnectionPreview(preview)}
                  aria-current={current ? 'true' : undefined}
                  className={`${MENU_ITEM} ${current ? 'font-medium' : ''}`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {preview.iconUrl
                      ? <img src={preview.iconUrl} alt="" className="size-3.5 flex-shrink-0" />
                      : <FileText size={14} className="flex-shrink-0 text-kumo-subtle" />}
                    <span className="truncate">{preview.title}</span>
                    {hasPending && (
                      <span role="img" aria-label="Changes waiting" className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-kumo-brand" />
                    )}
                  </span>
                </DropdownMenu.Item>
              )
            })}
            <DropdownMenu.Separator />
            <DropdownMenu.Item onClick={() => setIsEditingTitle(true)} className={MENU_ITEM}>
              Rename workspace
            </DropdownMenu.Item>
            <DropdownMenu.Item onClick={() => openShareModal(null)} className={MENU_ITEM}>
              Invite to workspace
            </DropdownMenu.Item>
            {workspaceMute && workspaceMute.workspaceId === id && (
              <WorkspaceNotificationsMenu
                workspaceId={workspaceMute.workspaceId}
                mute={workspaceMute.mute}
                onMuteChange={mute => setWorkspaceMute(prev =>
                  prev?.workspaceId === workspaceMute.workspaceId ? { ...prev, mute } : prev)}
              />
            )}
            <ReportFeedbackItem context={reportContext} opener={mobileMenuButtonRef} />
            {/* App-only actions are left out for a worktree rather than shown disabled, as the
                desktop header leaves out its full-screen button. */}
            {selectedWorkpieceSummary?.type !== 'worktree' && (
              <>
                <DropdownMenu.Item
                  disabled={selectedGadgetSummary === undefined || selectedGadgetSummary.chatId !== undefined}
                  onClick={() => { if (selectedGadgetSummary) openShareModal(selectedGadgetSummary.id) }}
                  className={MENU_ITEM}
                >
                  Share gadget
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  disabled={!selectedGadgetStub}
                  onClick={() => setBlueprintModalOpen(true)}
                  className={MENU_ITEM}
                >
                  Publish as blueprint…
                </DropdownMenu.Item>
                {!builtFromScratch && (
                  <DropdownMenu.Item
                    disabled={!selectedGadgetStub || !canUpdateFromBlueprint}
                    onClick={() => setBlueprintUpdateDialogOpen(true)}
                    className={MENU_ITEM}
                  >
                    <UpdateFromBlueprintLabel updateAvailable={blueprintUpdateAvailable} />
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Item
                  disabled={!mobilePreviewActive}
                  onClick={enterGadgetFullscreen}
                  className={MENU_ITEM}
                >
                  Full-screen preview
                </DropdownMenu.Item>
              </>
            )}
            {!metadata.owner && (
              <>
                <DropdownMenu.Separator />
                <DropdownMenu.Item
                  variant="danger"
                  onClick={() => setDeleteDialogOpen(true)}
                  className={MENU_ITEM_DANGER}
                >
                  Delete workspace
                </DropdownMenu.Item>
              </>
            )}
          </DropdownMenu.Content>
        </DropdownMenu>
      </div>

      {metadata.storageBytes !== undefined && (
        <WorkspaceStorageBanner storageBytes={metadata.storageBytes} />
      )}

      {/* ═══ BODY ═════════════════════════════════════════════════════════════ */}
      <div className="flex flex-1 min-h-0 relative overflow-hidden">

        {isViewActive && (
          <div
            role="progressbar"
            aria-label="Agent working"
            className="absolute left-0 z-10 h-0 max-md:!right-0 max-md:!top-0"
            style={{ top: simpleMode ? 0 : TABBAR_H, right: outputRailWidth }}
          >
            <div className="absolute left-0 right-0 h-0.5 bg-kumo-fill overflow-hidden">
              <div className="absolute inset-y-0 w-1/3 bg-kumo-brand animate-[thinking_1.5s_ease-in-out_infinite]" />
            </div>
          </div>
        )}

        {/* ── LEFT: Chat pane ──────────────────────────────────────────────────── */}
        <div
          className={`flex flex-col flex-shrink-0 max-md:!w-full ${showFullEditor ? 'max-md:hidden' : ''} ${workspaceTransitionClass} ${showFullEditor ? 'border-r border-kumo-line' : ''}`}
          style={{
            width: showFullEditor
              ? chatWidth
              : `calc(100% - ${outputRailWidth}px)`,
          }}
        >
          {overseer ? (
            <div className="flex-1 min-h-0 relative">
              <div className={layoutModeReady ? 'h-full' : 'h-full invisible'}>
                <ChatInterface
                  key={id}
                  workspaceId={id}
                  overseer={overseer.stub}
                  restricted={metadata?.containsRestrictedData === true}
                  modeReadOnly={isUseOnly}
                  ownsWorkspace={metadata !== null && !metadata.owner}
                  selectedChatId={shownChatId}
                  codeChatId={paneChatId}
                  returnChatId={agentChatId !== null ? workingChatId : null}
                  onNavigateToChat={navigateToChat}
                  onChatChangesChange={setChatChanges}
                  onLiveRowsChange={setLiveRows}
                  onLiveEditPreviewsChange={setLiveEditPreviews}
                  chatContent={chatContent}
                  onStreamingActiveFileChange={handleStreamingActiveFileChange}
                  pendingConsoleLogCount={shownConsoleLogCount}
                  consoleLogPreview={
                    shownConsoleLogCount > 0 ? formatConsoleLogs(consoleLogBufferRef.current) : ''
                  }
                  consoleLogSeverity={
                    consoleLogBufferRef.current.some(l => l.level === 'error')
                      ? 'error'
                      : consoleLogBufferRef.current.some(l => l.level === 'warn')
                      ? 'warn'
                      : 'info'
                  }
                  onConsumeConsoleLogs={consumeConsoleLogs}
                  onDiscardConsoleLogs={discardConsoleLogs}
                  constrainChatWidth
                  onChatCountChange={handleChatCountChange}
                  onChatListChange={handleChatListChange}
                  onAgentActiveChange={handleAgentActiveChange}
                  autoApproval={autoApproval}
                  onViewActivity={openActivity}
                  connectionPreviews={{
                    previews: chatPreviews, whole: wholeChatPreviews, onOpen: pickConnectionPreview,
                    onConnectionsChange: askChatPreviews,
                  }}
                  onAnyChatProposedChangesChange={setAnyChatProposedWorkpieces}
                  onChatsWithChangesChange={setChatsWithChanges}
                  onSelectedChatProposedChangesChange={setSelectedChatProposedWorkpieces}
                  onSelectedChatForkedChange={setSelectedChatForked}
                  onOpenGadget={handleSelectWorkpiece}
                  onOpenWorkpieceCode={handleOpenWorkpieceCode}
                  workpieceOf={workpieceOf}
                  outputOfWorkpiece={outputOfWorkpiece}
                  paneFocus={paneFocus}
                  latestFocusOffer={latestFocusOffer}
                  onOpenFocus={handleOpenFocus}
                />
              </div>

              {!layoutModeReady && (
                <div className="absolute inset-0 flex items-center justify-center bg-kumo-base">
                  <div className="flex flex-col items-center gap-3">
                    <div className="w-6 h-6 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
                    <p className="text-sm text-kumo-subtle">Loading conversation…</p>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center">
              <div className="w-6 h-6 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
            </div>
          )}
        </div>

        {/* ── Resize handle ───────────────────────────────────────────────────── */}
        <div
          className={`relative z-10 flex-shrink-0 touch-none cursor-col-resize overflow-visible bg-kumo-line max-md:hidden ${workspaceTransitionClass}`}
          style={{ width: showFullEditor ? 1 : 0 }}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
        >
          {/* Widened only to the right: the chat pane's scrollbar sits just left of the handle. */}
          {showFullEditor && <div className="absolute inset-y-0 left-0 -right-3" />}
        </div>

        {/* ── RIGHT: App / Code / Connections tabs ───────────────────────────── */}
        <div
          className={`flex flex-shrink-0 min-w-0 overflow-hidden bg-kumo-base max-md:!w-full max-md:!opacity-100 ${!showFullEditor ? 'max-md:hidden' : ''} ${workspaceTransitionClass}`}
          style={{
            width: showFullEditor ? `calc(100% - ${chatWidth}px - 1px)` : 0,
            opacity: showFullEditor ? 1 : 0,
          }}
        >
          <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
          <div
            className="hidden flex-shrink-0 items-center gap-2 border-b border-kumo-line px-3 md:flex"
            style={{ height: TABBAR_H }}
          >
            <div className="flex min-w-0 flex-1 items-center overflow-hidden">
              {paneShowsActivity ? (
                <PaneLabel icon={Pulse} title="Activity" />
              ) : paneSwitches ? (
                <PaneWorkpieceTabs
                  gadgets={visibleWorkpieces}
                  previews={tabPreviews}
                  open={panePreview ? { previewKey: previewKey(panePreview) } : { workpieceId: selectedWorkpieceId }}
                  onSelect={handleSelectWorkpiece}
                  onSelectPreview={pickConnectionPreview}
                  onDelete={requestGadgetDeletion}
                />
              ) : previewLabel ?? (selectedGadgetSummary ? (
                <GadgetContextMenu
                  trigger={(
                    // Focusable, so that the keyboard's menu key reaches it as it does a tab.
                    <PaneLabel
                      tabIndex={0}
                      workpiece={selectedGadgetSummary}
                      title={selectedGadgetSummary.title}
                      badge={selectedGadgetSummary.chatId !== undefined ? 'Draft' : undefined}
                    />
                  )}
                  onDelete={() => requestGadgetDeletion(selectedGadgetSummary)}
                />
              ) : selectedWorkpieceSummary && (
                // A worktree, which is its chat's own and goes with it.
                <PaneLabel workpiece={selectedWorkpieceSummary} title={selectedWorkpieceSummary.title} />
              ))}
            </div>

            <div className="flex flex-shrink-0 items-center gap-1.5">
              <div className={panePreview ? 'hidden' : 'flex items-center rounded-lg border border-kumo-line p-0.5'}>
                {paneShowsActivity
                  ? ACTIVITY_TABS.map(tab => (
                    <PaneTab
                      key={tab.value}
                      active={activityView === tab.value}
                      label={tab.label}
                      count={tab.value === 'review' ? pendingActionCount : undefined}
                      onClick={() => setActivityView(tab.value)}
                    />
                  ))
                  : rightTabs(selectedWorkpieceSummary).map(tab => (
                    <PaneTab
                      key={tab.value}
                      active={activeTab === tab.value}
                      label={tab.label}
                      onClick={() => handleTabSelect(tab.value)}
                    />
                  ))}
              </div>

              {paneShowsWorkpiece && (
                <GadgetExportMenu
                  gadget={selectedGadgetStub}
                  gadgetTitle={selectedGadgetSummary?.title ?? 'Gadget'}
                  chatId={previewChatId}
                  saveScope={gadgetSaveScope}
                />
              )}

              {/* A draft belongs to its chat until accepted, and only accepted gadgets can be shared. */}
              {paneShowsWorkpiece && selectedGadgetSummary && (
                <WorkshopIconButton
                  aria-label="Share gadget"
                  title={selectedGadgetSummary.chatId === undefined ? 'Share gadget' : 'Accept this draft to share it'}
                  onClick={() => openShareModal(selectedGadgetSummary.id)}
                  disabled={selectedGadgetSummary.chatId !== undefined}
                >
                  <ShareNetwork size={16} />
                </WorkshopIconButton>
              )}

              {paneShowsWorkpiece && selectedWorkpieceSummary?.type !== 'worktree' && (
                <WorkshopIconButton
                  aria-label="Enter full screen"
                  title={activeTab === 'app'
                    ? 'Full screen'
                    : `Full screen is available in ${formatOf(selectedGadgetSummary?.output).noun} view`}
                  onClick={enterGadgetFullscreen}
                  disabled={activeTab !== 'app'}
                >
                  <ArrowsOutSimple size={17} />
                </WorkshopIconButton>
              )}

              <WorkshopIconButton
                aria-label={panePreview ? 'Close preview'
                  : paneShowsActivity ? 'Close activity'
                  : selectedWorkpieceSummary?.type === 'worktree' ? 'Close worktree pane' : 'Close gadget pane'}
                title="Close"
                onClick={closeWorkspacePane}
              >
                <X size={16} />
              </WorkshopIconButton>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {paneShowsActivity && (
              <div className="flex h-11 items-center gap-1 overflow-x-auto border-b border-kumo-line px-2 md:hidden">
                {ACTIVITY_TABS.map(tab => (
                  <PaneTab
                    key={tab.value}
                    active={activityView === tab.value}
                    label={tab.label}
                    count={tab.value === 'review' ? pendingActionCount : undefined}
                    onClick={() => setActivityView(tab.value)}
                  />
                ))}
              </div>
            )}
            {panePreview && (
              // The header above is the wide layout's: here the preview says what it is of.
              <div className="flex h-11 flex-shrink-0 items-center gap-2 border-b border-kumo-line px-3 md:hidden">
                <div className="flex min-w-0 flex-1 items-center overflow-hidden">{previewLabel}</div>
              </div>
            )}
            {panePreview && overseer && previewPane.uiFocus && (
              <div className="min-h-0 flex-1">
                <ConnectionPreviewPane
                  key={`${previewKey(panePreview)} ${previewsCreated}`}
                  overseer={overseer.stub}
                  preview={panePreview}
                  chat={shownChatId === null ? null : { id: shownChatId, forked: selectedChatForked }}
                  focus={previewPane.uiFocus}
                  onCreated={created => {
                    setConnectionPreview(created)
                    setWorkspaceView(view => view?.mode === 'preview' ? { ...view, preview: created } : view)
                    setPreviewsCreated(count => count + 1)
                  }}
                  restricted={metadata?.containsRestrictedData === true}
                  closing={!showingPreview}
                  opening={showFullEditor && !paneOpened}
                />
              </div>
            )}
            {paneShowsActivity && (
              <div className="min-h-0 flex-1">
                <Activity
                  overseer={overseer.stub}
                  restricted={metadata?.containsRestrictedData === true}
                  view={activityView}
                  onViewChange={setActivityView}
                  autoApproval={autoApproval}
                  chats={chatsWithChanges}
                  onOpenChat={chatId => {
                    navigateToChat(chatId)
                    // The chat is where its changes are accepted; on a phone the pane hides it.
                    if (isSinglePaneLayout()) setWorkspaceVisibility('closed')
                  }}
                />
              </div>
            )}
            <div className={paneShowsWorkpiece ? 'contents' : 'hidden'}>
            <div
              ref={fullscreenOverlayRef}
              tabIndex={isGadgetFullscreen ? -1 : undefined}
              role={isGadgetFullscreen ? 'dialog' : undefined}
              aria-modal={isGadgetFullscreen ? true : undefined}
              aria-label={isGadgetFullscreen ? 'Gadget full screen' : undefined}
              className={
                activeTab !== 'app'
                  ? 'hidden'
                  : isGadgetFullscreen
                    ? 'visual-viewport-fixed z-20 bg-kumo-base outline-none'
                    : 'h-full'
              }
            >
              {selectedGadgetStub ? (
                <GadgetUI
                  key={selectedGadgetId}
                  gadget={selectedGadgetStub}
                  height="100%"
                  reloadTrigger={uiReloadTrigger}
                  isVisible={activeTab === 'app'}
                  chatId={previewChatId}
                  focus={gadgetFocus}
                  onConsoleLog={handleClientConsoleLog}
                  onIframeEscape={isGadgetFullscreen ? exitGadgetFullscreen : undefined}
                  onNoUiChange={handleNoUiChange}
                  onOpenAgentChat={handleOpenAgentChat}
                />
              ) : (
                <NoGadgetPlaceholder height="100%" />
              )}
              {isGadgetFullscreen && <FullscreenExitHint />}
            </div>

            <div className={activeTab === 'code' ? 'h-full' : 'hidden'}>
              {overseer && selectedWorkpieceSummary ? (
                <WorkpieceCodeInterface
                  // Per workspace, like the ChatInterface: its per-chat clients and per-workpiece
                  // memory are keyed by ids that another workspace reuses.
                  key={id}
                  overseer={overseer.stub}
                  summary={selectedWorkpieceSummary}
                  height="100%"
                  selectedChatId={paneChatId}
                  chatChanges={chatChanges}
                  liveRows={liveRows}
                  liveEditPreviews={liveEditPreviews}
                  pendingGadgetIds={pendingGadgetIds}
                  streamingActiveFile={streamingActiveFileForSelected}
                  isAgentActive={isAgentActive}
                  isVisible={activeTab === 'code'}
                  onHasCodeChange={setHasCode}
                  onChatContentChange={setChatContent}
                />
              ) : (
                <NoGadgetPlaceholder height="100%" />
              )}
            </div>

            <div className={activeTab === 'connections' ? 'h-full overflow-auto' : 'hidden'}>
              {overseer && selectedGadgetStub ? (
                <Connections
                  key={selectedGadgetId}
                  overseer={overseer.stub}
                  gadget={selectedGadgetStub}
                  chatId={paneChatId ?? undefined}
                  authenticatedApi={authenticatedApi}
                  onConnectionsChange={() => setUiReloadTrigger(t => t + 1)}
                  isVisible={activeTab === 'connections'}
                  onHasGatekeepersChange={setHasBindings}
                  ownsWorkspace={metadata !== null && !metadata.owner}
                />
              ) : (
                <NoGadgetPlaceholder height="100%" />
              )}
            </div>

            </div>
          </div>
          </div>
        </div>

        {showOutputRail && (
          <div className="flex flex-shrink-0 max-md:hidden">
            <WorkpiecePicker
              gadgets={allGadgets}
              worktrees={allWorktrees}
              selectedId={null}
              agentEditingId={streamingActiveFile?.workpieceId ?? null}
              hookedGadgetIds={hookedGadgetIds}
              expanded={workpieceRailExpanded}
              onExpandedChange={handleWorkpieceRailExpandedChange}
              onSelect={handleSelectWorkpiece}
              onRename={handleRenameWorkpiece}
              onDelete={requestGadgetDeletion}
              previews={chatPreviews}
              onSelectPreview={pickConnectionPreview}
              pendingActivityCount={pendingActionCount}
              onOpenActivity={() => openActivity(pendingActionCount > 0 ? 'review' : 'history')}
            />
          </div>
        )}
      </div>

      {/* Share modal. Kept mounted while closed, so an invite still in flight reports back when
          it is reopened; keyed by what it shares, so nothing carries over between targets. */}
      {overseer && metadata && (
        <>
          {(sharedGadgetId === null || sharedGadget) && (
            <ShareModal
              key={`${metadata.id}:${sharedGadgetId ?? 'workspace'}`}
              open={shareModalOpen}
              onClose={() => setShareModalOpen(false)}
              overseer={overseer.stub}
              metadata={metadata}
              target={sharedGadget
                ? { kind: 'gadget', gadgetId: sharedGadget.id, title: sharedGadget.title }
                : { kind: 'workspace' }}
              currentUser={userInfo}
              authenticatedApi={authenticatedApi}
              // Of the workspace the deletion was started in, which may no longer be the one shown.
              onConnectionDeleted={gatekeeperId => connectionGoneRef.current(id, gatekeeperId)}
            />
          )}
          {selectedGadgetStub && (
            <BlueprintModal
              open={blueprintModalOpen}
              onClose={() => setBlueprintModalOpen(false)}
              overseer={overseer.stub}
              gadget={selectedGadgetStub}
              metadata={metadata}
            />
          )}
          {blueprintUpdateDialogOpen && selectedGadgetStub && selectedGadgetSummary && (
            <UpdateFromBlueprintDialog
              gadget={{
                title: selectedGadgetSummary.title,
                upstream: selectedGadgetSummary.upstream,
                client: selectedGadgetStub,
              }}
              overseer={overseer.stub}
              publicApi={publicApi}
              authenticatedApi={authenticatedApi}
              userId={isCurrentUserConfirmed ? currentUser?.id : undefined}
              onClose={() => setBlueprintUpdateDialogOpen(false)}
              onProposed={chatId => {
                setBlueprintUpdateDialogOpen(false)
                navigateToChat(chatId)
                // The proposal is in the chat, with whatever the agent says of it, and so is the
                // way to accept it. Where a pane hides the chat, selecting it is not showing it.
                if (isSinglePaneLayout()) setWorkspaceVisibility('closed')
              }}
            />
          )}
        </>
      )}

      <DeleteConfirmationDialog
        open={deleteDialogOpen}
        title="Delete workspace?"
        description={<>This removes <span className="font-medium text-kumo-default">{metadata.title}</span>. You can&apos;t undo this.</>}
        isDeleting={isDeleting}
        onOpenChange={setDeleteDialogOpen}
        onConfirm={handleDeleteConfirm}
      />
      {gadgetToDelete && gadgetToDelete.workspaceId === id && (
        <DeleteGadgetDialog
          key={gadgetToDelete.gadget.id}
          gadget={gadgetToDelete.gadget}
          onDelete={handleDeleteGadget}
          onClosed={() => setGadgetToDelete(null)}
        />
      )}
      {observerConfigModal}

    </div>
  )
}
