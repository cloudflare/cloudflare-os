import { useState, useEffect, useCallback, useMemo, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { useParams, useNavigate, useSearch } from '@tanstack/react-router'
import { useKumoToastManager } from '@cloudflare/kumo'
import {
  ChatCircle,
  Code,
  GitBranch,
  GitCommit,
  ListChecks,
  FileText,
  Plugs,
  SidebarSimple,
  TerminalWindow,
  X,
  ArrowLineLeft,
  ArrowLineRight,
  Robot,
} from '@phosphor-icons/react'
import { RpcStub, RpcTarget } from 'capnweb'
import { useAuthenticatedApi } from './AuthContext'
import { useReportOpenProject, useSidebarData } from './features/sidebar/SidebarDataProvider'
import { useConnectionLost, useRpcStub } from './RpcContext'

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
  AiChatMetadata,
  BoundHookInfo,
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
import ChatInterface, {
  type ActiveFileTarget,
  type ChatCodeChanges,
  type ChatLiveChangeRows,
  type ChatLiveEditPreviews,
} from './ChatInterface'
import { FormatGlyph } from './components/format/FormatVisuals'
import ShareModal from './ShareModal'
import { DeleteGadgetDialog } from './features/gadget-deletion/DeleteGadgetDialog'
import BlueprintModal from './BlueprintModal'
import { UpdateFromBlueprintDialog } from './features/blueprint-updates/UpdateFromBlueprintDialog'
import { useBlueprintUpdateAvailable } from './features/blueprint-updates/useBlueprintUpdateAvailable'
import { reportVisibleChat } from './features/notifications/visibleChat'
import type { ReportFeedbackContext } from './features/feedback-reports/ReportFeedbackHost'
import { reportWorkspaceAccess } from './features/feedback-reports/reportWorkspaceAccess'
import { ExpiredGatekeepersButton } from './components/ExpiredAccountsProvider'
import { WorkspaceStorageBanner } from './features/workspace-storage/WorkspaceStorageBanner'
import { WorkshopButton } from './components/WorkshopControls'
import { useActionEntries, useActions } from './useActions'
import { ConnectionPreviewPane } from './features/connection-preview/ConnectionPreviewPane'
import {
  itemFocusOf, previewAt, previewKey, previewOffers, type ConnectionPreview,
} from './features/connection-preview/connectionPreview'
import { ClosedPreviewsMenu } from './features/connection-preview/ClosedPreviewsMenu'
import { useAutoOpenConnectionPreview } from './features/connection-preview/useAutoOpenConnectionPreview'
import { usePendingConnectionPreviews } from './features/connection-preview/usePendingConnectionPreviews'
import { usePreviewFocus } from './features/connection-preview/usePreviewFocus'
import DeleteConfirmationDialog from './components/DeleteConfirmationDialog'
import ReconnectingChip from './components/ReconnectingChip'
import WorkspaceOpenErrorPage from './components/WorkspaceOpenErrorPage'
import { observerOpenFailureMessage, useWorkspaceOpen } from './useWorkspaceOpen'
import { reportIssue } from './errorReporting'
import { useGadgetExport } from './GadgetExportMenu'
import type { TitledFocus } from './features/gadget-focus/paneFocus'
import { useFocusUrl, withWorkpiece } from './features/gadget-focus/useFocusUrl'
import { usePaneFocus } from './features/gadget-focus/usePaneFocus'
import { ChatTokenIndex } from './features/chat/agents/chatTokenIndex'
import { FullscreenExitHint } from './components/FullscreenExitHint'
import TitleBar from './features/workspace/TitleBar'
import TitleBarButton from './features/workspace/TitleBarButton'
import Breadcrumb, { type Crumb } from './features/workspace/Breadcrumb'
import { branchStateOf } from './features/workspace/branchState'
import ChatActionsMenu from './features/workspace/ChatActionsMenu'
import GadgetMenuItems from './features/workspace/GadgetMenuItems'
import WorkpiecePane, { type PaneView } from './features/workspace/WorkpiecePane'
import type { PaneTab } from './features/workspace/PaneTabStrip'
import {
  WORKPIECE_VIEWS, parseWorkpieceTabKey, primaryView, workpieceTabKey, type WorkpieceView,
} from './features/workspace/paneTabs'
import SidebarToggle from './features/workspace/SidebarToggle'
import ConsoleTab, { type ConsoleEntry } from './features/workspace/ConsoleTab'
import CommitsTab from './features/workspace/CommitsTab'
import DetailsRail, { DETAILS_RAIL_WIDTH, RAIL_TOGGLE_ATTRIBUTE } from './features/details-rail/DetailsRail'
import { useDetailsRailOpen } from './features/details-rail/detailsRailPrefs'
import ProjectCard from './features/details-rail/ProjectCard'
import { useProjectSharing } from './features/details-rail/useProjectSharing'
import { useSidebarSharingVersion } from './features/sidebar/WorkspaceActionsProvider'
import TitlePresence, { othersHere } from './features/workspace/TitlePresence'
import BranchCard from './features/details-rail/BranchCard'
import GadgetsCard from './features/details-rail/GadgetsCard'
import GatekeepersCard from './features/details-rail/GatekeepersCard'
import WorktreesCard from './features/details-rail/WorktreesCard'
import ActionsCard from './features/details-rail/ActionsCard'
import HooksCard from './features/details-rail/HooksCard'
import BackgroundAgentsCard from './features/details-rail/BackgroundAgentsCard'
import ContextCard from './features/details-rail/ContextCard'
import { useAgentSpawners } from './features/details-rail/useAgentSpawners'
import BackgroundAgentPane from './features/workspace/BackgroundAgentPane'
import { usePresence } from './components/usePresence'

const NO_HOOKS: readonly BoundHookInfo[] = []

// ─── console log subscriber ───────────────────────────────────────────────────

class ConsoleLogSubscriberImpl extends RpcTarget implements ConsoleLogSubscriber {
  selectedChatIdRef: { current: number | null } = { current: null }
  logBufferRef: { current: ConsoleEntry[] } = { current: [] }
  onBufferUpdated: () => void = () => {}
  onEntries: (entries: ConsoleEntry[]) => void = () => {}

  async event(chatId: number | null, logs: ConsoleLogEvent[]) {
    for (const log of logs) {
      const method = (console as any)[log.level] ?? console.log
      method('server:', ...log.message)
    }
    // If the logs are not associated with any chat, deliver to the current chat. If they are
    // associated with a chat, this implies that the logs come from a version of the gadget that
    // has proposed changes from that chat; only deliver if it matches the current chat.
    if (chatId === null || chatId === this.selectedChatIdRef.current) {
      const entries = logs.map(l => ({ ...l, source: 'server' as const }))
      this.logBufferRef.current.push(...entries)
      this.onBufferUpdated()
      this.onEntries(entries)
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

function formatConsoleLogs(logs: ConsoleEntry[]): string {
  const lines = logs.map(log => {
    const parts = log.message.map(p => (typeof p === 'string' ? p : JSON.stringify(p)))
    return `[${log.source} ${log.level}] ${parts.join(' ')}`
  })
  return 'Console logs:\n' + lines.join('\n')
}

// ─── pane views ───────────────────────────────────────────────────────────────

type RightTab = WorkpieceView

// A view's glyph on its own tab; a workpiece's own tab is drawn with the workpiece's.
const VIEW_GLYPHS: Record<Exclude<WorkpieceView, 'app'>, ReactNode> = {
  code: <Code size={13} />,
  connections: <Plugs size={13} />,
  console: <TerminalWindow size={13} />,
  commits: <GitCommit size={13} />,
}

// How a workpiece is drawn in tabs and labels: a gadget by its format, a worktree as a branch.
function WorkpieceGlyph({ summary }: { summary: WorkpieceSummary }) {
  if (summary.type === 'worktree') return <GitBranch size={13} />
  return <FormatGlyph output={summary.output} size="sm" />
}

const ACTIVITY_TABS: PaneView<ActivityView>[] = [
  { value: 'review', label: 'Waiting' },
  { value: 'auto', label: 'Rules' },
  { value: 'history', label: 'Log' },
]

// The pane's tab for the action log (or a gatekeeper's preview, shown in its place).
const ACTIONS_TAB = 'actions'
// The pane's tab for a background agent: its configuration and runs.
const AGENT_TAB = 'agent'

// The console keeps the last lines only; nothing is stored server-side to page back to.
const CONSOLE_HISTORY_LIMIT = 2000

const CHAT_WIDTH_STORAGE_KEY = 'gadgets:workshop:chatWidth'
const MIN_CHAT_WIDTH = 280
const MIN_WORKSPACE_WIDTH = 400
const DEFAULT_CHAT_WIDTH = 420

const isBrowser = typeof window !== 'undefined'

// Against the page body, which sits beside the shell's sidebar; the window's width is only a
// first guess until the body has been measured.
function clampChatWidth(width: number, containerWidth = isBrowser ? window.innerWidth : 0) {
  if (!isBrowser) return Math.max(MIN_CHAT_WIDTH, Math.min(DEFAULT_CHAT_WIDTH, width))
  const max = Math.max(MIN_CHAT_WIDTH, containerWidth - MIN_WORKSPACE_WIDTH)
  return Math.max(MIN_CHAT_WIDTH, Math.min(max, width))
}

// The page sits beside the shell's sidebar, so measure against the body row, which is the resize
// handle's parent, rather than the viewport. A rail docked beside the chat is left of the handle
// too, and not the chat's.
function chatWidthAtPointer(e: ReactPointerEvent<HTMLDivElement>, railWidth: number) {
  const body = e.currentTarget.parentElement?.getBoundingClientRect()
  return body
    ? clampChatWidth(e.clientX - body.left - railWidth, body.width - railWidth)
    : clampChatWidth(e.clientX - railWidth)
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

function NoGadgetPlaceholder() {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center">
      <p className="m-0 max-w-[360px] text-[13px] leading-[19px] text-kumo-subtle">
        Nothing to show. Ask the agent in a chat to build a gadget, and it will appear here.
      </p>
    </div>
  )
}

// ─── component ────────────────────────────────────────────────────────────────

/**
 * The workspace page: the title bar, then the chat (when the URL names one, or a new chat's
 * composer), the details rail beside it, and the workpiece pane, which pushes the chat left when
 * opened and fills the page for a gadget opened without a chat.
 */
export default function GadgetEditor() {
  const params = useParams({ strict: false }) as { id?: string }
  const id = params.id
  const navigate = useNavigate()
  const { authenticatedApi, currentUser, isCurrentUserConfirmed } = useAuthenticatedApi()
  const publicApi = useRpcStub()

  const {
    chat: chatParam, agent: agentParam, w: workpieceParam, at: atParam, showChat: showChatParam,
    showActions: showActionsParam,
  } = useSearch({ strict: false }) as {
    chat?: number; agent?: number; w?: number; at?: string; showChat?: true; showActions?: true
  }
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
  // Counts the subscription's deliveries: the backend re-sends a gadget when a binding of it or
  // of a background agent it binds changes, which the summary itself may not show.
  const [workpiecesVersion, setWorkpiecesVersion] = useState(0)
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

  // ── renaming in the title bar and the pane's tabs ─────────────────────────────
  const [renamingCrumb, setRenamingCrumb] = useState<string | null>(null)
  const [renamingTab, setRenamingTab] = useState<string | null>(null)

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
    onMetadata: () => {},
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
  // The shell's sidebar already shows the socket-level outage.
  const showWorkspaceReconnecting = connectionLost && !rpcConnectionLost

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
  // The page's width beside the shell's sidebar, which decides whether the rail fits beside the
  // chat; the window's until the page has been measured.
  const [pageWidth, setPageWidth] = useState(() => isBrowser ? window.innerWidth : 0)
  // The docked rail's width while one is, which the divider's drag leaves out of the chat's.
  const dockedRailWidthRef = useRef(0)
  const [isResizing, setIsResizing] = useState(false)
  const [chosenTab, setActiveTab] = useState<RightTab>('app')
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView | null>(() =>
    getStoredWorkspaceView(id)
  )
  const [activityView, setActivityView] = useState<ActivityView>('history')
  // Whether the action log has a tab in the pane, shown or not.
  const [actionsTabOpen, setActionsTabOpen] = useState(false)
  // The background agent with a tab in the pane, shown or not. The log and the agent share the
  // pane's non-workpiece mode (`activity`); `otherTab` says which of the two is in front.
  const [agentTab, setAgentTab] = useState<WorkpieceId | null>(null)
  const [otherTab, setOtherTab] = useState<'actions' | 'agent'>('actions')
  // The pane's tabs of workpieces and of their views, by key (see workpieceTabKey), in the order
  // opened, per workspace. The active one is the URL's `w` on the view chosen.
  const [openTabs, setOpenTabs] = useState<readonly string[]>([])
  // The chat column, hidden by the user so the pane has the whole page.
  const [chatHidden, setChatHidden] = useState(false)
  // A new chat opened beside a gadget shown without one (the title bar's Chat button), by the
  // gadget it was opened for: another gadget's page is that gadget's again.
  const [chatBesideFor, setChatBesideFor] = useState<WorkpieceId | null>(null)
  const detailsRail = useDetailsRailOpen()
  // Where the rail has no room beside the chat, or on a gadget's page, it is an overlay, closed
  // until asked for.
  const [railOverlayOpen, setRailOverlayOpen] = useState(false)
  // Asks the rail's Project card to expand and scroll into view (the title bar's presence); reset
  // while the rail is closed, so opening it otherwise leaves the cards as they were.
  const [projectReveal, setProjectReveal] = useState(0)
  // Bumped as the share dialog closes, so the Project card reads who has access again.
  const [sharingVersion, setSharingVersion] = useState(0)
  // A connection preview shows in the Activity pane's place and shares its open and close handling.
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
      if (focusBeforeFullscreenRef.current.isConnected) focusBeforeFullscreenRef.current.focus()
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
  const [agentActivity, setAgentActivity] = useState<{chatId: number | null; active: boolean}>({
    chatId: null, active: false,
  })
  // The workpieces the selected chat proposes changes to (see
  // AiChatMetadata.proposedChangeWorkpieces): drives per-gadget draft previews below.
  const [selectedChatProposedWorkpieces, setSelectedChatProposedWorkpieces] =
    useState<readonly WorkpieceId[]>([])
  // Whether the selected chat is forked, which puts a connection's preview on its branch.
  const [selectedChatForked, setSelectedChatForked] = useState(false)
  // The chat the user works in, which the gadget pane follows: its drafts, the preview, the
  // console logs. A spawned agent's chat is never it, though one can be shown over it.
  const workingChatId = urlChatId
  const shownChatId = agentChatId ?? workingChatId
  // The workspace's chats as ChatInterface last listed them; null until it has. Tagged with the
  // workspace, since the editor stays mounted when it moves to another, whose chats reuse the ids.
  const [chatListOf, setChatListOf] =
    useState<{ workspaceId: string; chats: readonly AiChatMetadata[] } | null>(null)
  const chatList = chatListOf !== null && chatListOf.workspaceId === id ? chatListOf.chats : null
  const chatListReady = chatList !== null
  const chatMetadataOf = (chatId: number | null) =>
    chatId === null ? undefined : chatList?.find(chat => chat.id === chatId)

  // Gadgets are the workspace's apps: the ones that can be the open app, be previewed, hold
  // bindings, and be persisted as the workspace's view. Worktrees are chat-private repositories
  // with only code to show; they ride alongside as pending gadgets do.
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

  // The working chat's worktrees (a worktree is chat-scoped for its whole life, exactly as a
  // pending gadget is until accepted), and those of a spawned agent's chat shown over it, the one
  // kind of workpiece such a chat can own.
  const visibleWorktrees = useMemo(() => [
    ...allWorktrees.filter(w => w.chatId === workingChatId),
    ...agentChatId !== null ? allWorktrees.filter(w => w.chatId === agentChatId) : [],
  ], [allWorktrees, workingChatId, agentChatId])
  // Everything the pane can show for the working chat: the visible gadgets, then the worktrees.
  const visibleWorkpieces: WorkpieceSummary[] = useMemo(
    () => [...visibleGadgets, ...visibleWorktrees], [visibleGadgets, visibleWorktrees])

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
  // The selected workpiece when it is a gadget: the app-only surfaces (preview, Bindings,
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
  // going to a different one instead auto-switch the selection; see the effect below.)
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
  // Bumped by the rail's hook switches, so the list is read again once a change has gone through.
  const [hooksVersion, setHooksVersion] = useState(0)
  const [hooks, setHooks] = useState<readonly BoundHookInfo[]>(NO_HOOKS)
  useEffect(() => {
    if (!overseer || metadata === null || isUseOnly) return
    let cancelled = false
    overseer.stub.listHooks()
      .then(listed => {
        if (!cancelled) setHooks(listed)
      })
      .catch(err => reportIssue('gadget-hook-indicators.load', err))
    return () => { cancelled = true }
  }, [overseer, hookSignature, hooksVersion, metadata !== null, isUseOnly])
  // Cleared on leaving the workspace, so another one's hooks are never shown.
  useEffect(() => () => setHooks(NO_HOOKS), [overseer])
  const hookedGadgetIds = useMemo(
    () => new Set(hooks.filter(h => h.enabled).map(h => h.gadgetId)), [hooks])
  const pendingActionCount = pendingActions.length
  const waitingByGadget = useMemo(() => {
    const counts = new Map<WorkpieceId, number>()
    for (const entry of pendingActions) {
      if (entry.gadgetId !== undefined) counts.set(entry.gadgetId, (counts.get(entry.gadgetId) ?? 0) + 1)
    }
    return counts
  }, [pendingActions])
  // A use-only session's GadgetUseView subscribes for itself.
  const presence = usePresence(isUseOnly ? null : overseerStub)
  // Read again as a share dialog closes, this page's or the sidebar's, and as someone arrives, who
  // may have just redeemed a share link. A use collaborator may not list who has access.
  const sidebarSharingVersion = useSidebarSharingVersion(id)
  const sharing = useProjectSharing(
    metadata !== null && !isUseOnly ? overseerStub : null,
    `${sharingVersion}|${sidebarSharingVersion}|${presence.map(p => `${p.user.id}:${p.role}`).toSorted().join()}`,
  )
  // What the bindings of the visible gadgets (and so the rail's gatekeepers and background agents)
  // may have changed with: the gadgets and their commits, the chat's proposed changes, its runs.
  const bindingsVersion = [
    workpiecesVersion,
    selectedChatProposedWorkpieces.join(),
    chatList?.filter(chat => chat.spawnerId !== undefined).length ?? 0,
  ].join('|')
  const spawners = useAgentSpawners({
    overseer: overseerStub, chatId: workingChatId, version: bindingsVersion, enabled: metadata !== null && !isUseOnly,
  })

  // Not the selected gadget's stub: the page renders without it (the pane is blank until it
  // arrives), and waiting for it here unmounted the whole page, chat included, whenever the pane
  // moved to a gadget from something that isn't one, such as a worktree's tab.
  const workspaceLoading = !metadata || !overseer || !workpiecesReady
  const chatRendered = !error && !workspaceLoading

  // ── regions ──────────────────────────────────────────────────────────────────
  // What the URL names decides what is in the centre: a chat (or a run), a gadget with no chat
  // (which then fills the page), or neither, which is a new chat's composer. The pane opens beside
  // a chat for whatever the user opened there.
  const hasChatInUrl = urlChatId !== null || agentChatId !== null
  if (chatBesideFor !== null && (hasChatInUrl || chatBesideFor !== urlWorkpieceId)) setChatBesideFor(null)
  const chatBeside = chatBesideFor !== null && chatBesideFor === urlWorkpieceId
  const gadgetOnly = !hasChatInUrl && !chatBeside && urlWorkpieceId !== null
  const composerOnly = !hasChatInUrl && !chatBeside && urlWorkpieceId === null
  // Arriving at a gadget's page (its sidebar row) shows the gadget, and its UI when coming from
  // elsewhere, whichever view was last chosen.
  const gadgetPage = gadgetOnly ? urlWorkpieceId : null
  const [shownGadgetPage, setShownGadgetPage] = useState<WorkpieceId | null>(null)
  if (gadgetPage !== shownGadgetPage) {
    setShownGadgetPage(gadgetPage)
    if (gadgetPage !== null) {
      if (shownGadgetPage === null) setActiveTab('app')
      if (workspaceView?.mode === 'activity') setWorkspaceView({ mode: 'app', appId: gadgetPage })
    }
  }
  // Another chat (or run) picked, from the sidebar say, is one to see: a chat hidden behind the
  // pane comes back.
  const [chatShownFor, setChatShownFor] = useState(shownChatId)
  if (chatShownFor !== shownChatId) {
    setChatShownFor(shownChatId)
    setChatHidden(false)
  }
  const showingActivity = workspaceView?.mode === 'activity'
  const paneShowsWorkpiece = !showingActivity && selectedWorkpieceSummary !== undefined &&
    (gadgetOnly || (!composerOnly && workspaceView?.mode === 'app'))
  const paneOpen = showingActivity || paneShowsWorkpiece
  const chatShown = !paneOpen || (!gadgetOnly && !chatHidden)
  // The rail is the chat's: beside it, between it and the pane, wherever a chat (or an action log
  // beside a new chat's composer) is shown, as a column while it fits there with the chat and the
  // pane at their minimum widths, else as an overlay over the chat's right edge. A gadget's page
  // offers it as an overlay at the pane's left edge; a chat hidden behind the pane hides it too.
  const railAllowed = chatShown ? !composerOnly || paneOpen : gadgetOnly
  const railFits = chatShown &&
    pageWidth >= MIN_CHAT_WIDTH + DETAILS_RAIL_WIDTH + (paneOpen ? MIN_WORKSPACE_WIDTH : 0)
  if ((!railAllowed || railFits) && railOverlayOpen) setRailOverlayOpen(false)
  const railDocked = railAllowed && railFits && detailsRail.open
  const railShown = railDocked || railOverlayOpen
  dockedRailWidthRef.current = railDocked ? DETAILS_RAIL_WIDTH : 0
  // A workpiece view the pane comes to show gets a tab, which it keeps once the pane moves on.
  // Only on arrival: a tab closed while the URL still names its workpiece, until a navigation
  // lands, stays closed.
  // The log's tab in front doesn't count as leaving the workpiece; closing the pane does.
  const shownWorkpieceTab = paneShowsWorkpiece && selectedWorkpieceSummary
    ? workpieceTabKey(selectedWorkpieceSummary.id, activeTab, selectedWorkpieceSummary.type)
    : null
  const [tabbedKey, setTabbedKey] = useState<string | null>(null)
  // A workpiece picked whose navigation hasn't landed yet: its view is chosen already, and must not
  // be recorded as a tab of the workpiece the URL still names.
  const [requestedWorkpiece, setRequestedWorkpiece] = useState<WorkpieceId | null>(null)
  // Landed, or gone (a deleted gadget can never be selected).
  if (requestedWorkpiece !== null && (requestedWorkpiece === selectedWorkpieceId ||
      !visibleWorkpieces.some(w => w.id === requestedWorkpiece))) setRequestedWorkpiece(null)
  if (!paneOpen && tabbedKey !== null) setTabbedKey(null)
  if (shownWorkpieceTab !== null && shownWorkpieceTab !== tabbedKey &&
      (requestedWorkpiece === null || requestedWorkpiece === selectedWorkpieceId)) {
    setTabbedKey(shownWorkpieceTab)
    if (!openTabs.includes(shownWorkpieceTab)) setOpenTabs([...openTabs, shownWorkpieceTab])
  }
  if (showingActivity && otherTab === 'agent' && agentTab === null) setOtherTab('actions')
  const showingAgent = showingActivity && otherTab === 'agent' && agentTab !== null
  // The action log (or a gatekeeper preview in its place) is in front.
  const showingLog = showingActivity && !showingAgent
  if (showingLog && !actionsTabOpen) setActionsTabOpen(true)
  const panePreview = showingLog ? connectionPreview : null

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
  // Offered from the menu of the gadget's tab, which brings the tab to the front as it opens.
  const gadgetExport = useGadgetExport({
    gadget: selectedGadgetStub,
    gadgetTitle: selectedGadgetSummary?.title ?? 'Gadget',
    chatId: previewChatId,
    saveScope: gadgetSaveScope,
  })

  // ── console log buffering ────────────────────────────────────────────────────
  // Two buffers: what the chat offers its agent (consumed when sent), and the Console tab's
  // history, which only Clear empties.
  const consoleLogSubscriberRef = useRef(new ConsoleLogSubscriberImpl())
  const consoleLogBufferRef = useRef<ConsoleEntry[]>([])
  const [consoleLogCount, setConsoleLogCount] = useState(0)
  const [consoleHistory, setConsoleHistory] = useState<readonly ConsoleEntry[]>([])
  const appendConsoleHistory = useCallback((entries: ConsoleEntry[]) => {
    setConsoleHistory(history => [...history, ...entries].slice(-CONSOLE_HISTORY_LIMIT))
  }, [])
  const workingChatIdRef = useRef(workingChatId)
  workingChatIdRef.current = workingChatId
  const paneChatIdRef = useRef(paneChatId)
  paneChatIdRef.current = paneChatId
  consoleLogSubscriberRef.current.selectedChatIdRef = workingChatIdRef
  consoleLogSubscriberRef.current.logBufferRef = consoleLogBufferRef
  consoleLogSubscriberRef.current.onBufferUpdated = () =>
    setConsoleLogCount(consoleLogBufferRef.current.length)
  consoleLogSubscriberRef.current.onEntries = appendConsoleHistory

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
  // Clamped in CSS too, so the pane keeps its minimum when the shell's sidebar expands, which
  // narrows the page before the body's observer below has caught up. A docked rail is the chat
  // column's too, beside the chat's own width.
  const railWidth = railDocked ? DETAILS_RAIL_WIDTH : 0
  const shownChatWidth = `calc(max(${MIN_CHAT_WIDTH}px, min(${chatWidth}px, 100% - ${MIN_WORKSPACE_WIDTH + railWidth}px)) + ${railWidth}px)`

  const handleClientConsoleLog = useCallback((log: ConsoleLogEvent) => {
    const method = (console as any)[log.level] ?? console.log
    method('client:', ...log.message)
    const entry = { ...log, source: 'client' as const }
    appendConsoleHistory([entry])
    if (workingChatIdRef.current !== null) {
      consoleLogBufferRef.current.push(entry)
      setConsoleLogCount(consoleLogBufferRef.current.length)
    }
  }, [appendConsoleHistory])

  const persistChatWidth = useCallback((width: number) => {
    try {
      window.localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, String(Math.round(width)))
    } catch {
      // private mode / sandboxed iframes
    }
  }, [])

  // Keeps the stored chat width within the page body as the window or the shell's sidebar changes.
  const observeBody = useCallback((body: HTMLDivElement | null) => {
    if (!body) return
    const observer = new ResizeObserver(() => {
      setPageWidth(body.clientWidth)
      setChatWidth(width => clampChatWidth(width, body.clientWidth - dockedRailWidthRef.current))
    })
    observer.observe(body)
    return () => observer.disconnect()
  }, [])

  const setWorkspaceVisibility = useCallback((visibility: 'open' | 'closed', appId?: WorkpieceId) => {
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

  // Arriving at a chat with ?w= (a link, a notification) has to show that workpiece beside it,
  // not whichever view this workspace was last left on -- selectedGadgetId already honours the
  // parameter, but the stored view is what decides whether the pane is open at all. A gadget with
  // no chat fills the page whatever the view says, and leaves it alone.
  //
  // Honoured once per workpiece so it doesn't reopen the pane when the user closes it while the
  // parameter is still in the URL.
  const openedWorkpieceParamRef = useRef<WorkpieceId | null>(null)
  useEffect(() => {
    if (!workpiecesReady || urlWorkpieceId === null || !hasChatInUrl) return
    if (openedWorkpieceParamRef.current === urlWorkpieceId) return
    if (!visibleWorkpieces.some(g => g.id === urlWorkpieceId)) return
    openedWorkpieceParamRef.current = urlWorkpieceId
    setWorkspaceVisibility('open', urlWorkpieceId)
  }, [workpiecesReady, urlWorkpieceId, hasChatInUrl, visibleWorkpieces, setWorkspaceVisibility])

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
  // A use collaborator's page shows a gadget even with no `w`; naming it in the URL is what lets
  // the sidebar highlight that gadget's row.
  useEffect(() => {
    if (!isUseOnly || id === undefined || urlWorkpieceId !== null || selectedGadgetId === null) return
    navigate({
      to: '/workspace/$id',
      params: { id },
      search: (prev: Record<string, unknown>) => withWorkpiece(prev, selectedGadgetId),
      hash: true,
      replace: true,
    })
  }, [isUseOnly, id, urlWorkpieceId, selectedGadgetId, navigate])
  const {
    uiFocus: gadgetFocus, paneFocus: gadgetPaneFocus, latestOfferId: gadgetLatestOffer, onFocusOpened,
    onWorkpieceSelected, onWorkspaceChange: forgetPaneFocus,
  } = usePaneFocus({
    uiFocus: focusUrl,
    gadget: selectedGadgetSummary,
    pane: !paneOpen ? null : showingActivity ? 'activity' : 'workpiece',
    singlePane: false,
  })
  // A connection's preview is drawn in a gadget's place, in the activity pane's, and is offered
  // as one: by its connection, which is what the agent knows.
  const previewFocus = usePreviewFocus(id)
  const previewPane = usePaneFocus({
    uiFocus: connectionPreview ? previewFocus.focusOf(connectionPreview) : undefined,
    gadget: connectionPreview ? {
      id: connectionPreview.gatekeeperId,
      title: connectionPreview.connectionTitle ?? connectionPreview.title,
    } : undefined,
    pane: !paneOpen ? null : showingLog ? 'workpiece' : 'activity',
    singlePane: false,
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
    setActionsTabOpen(true)
    setOtherTab('actions')
    setActivityView(initialView)
    setConnectionPreview(null)
    setWorkspaceView({ mode: 'activity', appId: selectedWorkpieceIdRef.current ?? undefined })
  }, [])
  // The log's tab, picked again: whatever it last showed, a preview included.
  const showActivityTab = () => {
    setOtherTab('actions')
    setWorkspaceView({ mode: 'activity', appId: selectedWorkpieceIdRef.current ?? undefined })
  }
  // A background agent's configuration and runs, in the pane's agent tab.
  const openAgent = (spawnerId: WorkpieceId) => {
    setAgentTab(spawnerId)
    setOtherTab('agent')
    setRailOverlayOpen(false)
    setWorkspaceView({ mode: 'activity', appId: selectedWorkpieceIdRef.current ?? undefined })
  }

  const openConnectionPreview = useCallback((preview: ConnectionPreview) => {
    openActivity(activityView)
    setConnectionPreview(preview)
  }, [openActivity, activityView])
  // The user's own opening of a preview asks for its focus again, as picking a gadget does.
  const offerPreviewFocus = previewPane.onWorkpieceSelected
  const pickConnectionPreview = useCallback((preview: ConnectionPreview) => {
    openConnectionPreview(preview)
    offerPreviewFocus()
  }, [openConnectionPreview, offerPreviewFocus])

  // One asking for each stay in a workspace, where a connection's number means one connection.
  const offersPreview = useMemo(
    () => previewOffers(() => authenticatedApi.listGatekeeperVendors()), [authenticatedApi, id])
  // A connection gone from a workspace is offered no more there, and takes its preview with it, in
  // the pane or behind the chat. Read at call time: a deletion started under one preview may finish
  // under another, or once the editor shows another workspace, which numbers its connections afresh.
  const connectionGoneRef = useRef<(workspaceId: string | undefined, gatekeeperId: WorkpieceId) => void>(() => {})
  connectionGoneRef.current = (workspaceId, gatekeeperId) => {
    if (workspaceId !== id) return
    offersPreview.deleted(gatekeeperId)
    if (connectionPreview?.gatekeeperId !== gatekeeperId) return
    if (showingLog) closeActivityTab()
    setConnectionPreview(null)
  }
  const dismissConnectionPreview = useAutoOpenConnectionPreview(overseerStub, id, openConnectionPreview,
    offersPreview, discarded => {
      // Its connection went with the draft.
      connectionGoneRef.current(id, discarded)
    }, workingChatId)

  // A preview that is closed while its connection has changes waiting can be opened again.
  const shownPreview = showingLog && connectionPreview ? previewKey(connectionPreview) : undefined
  const pendingPreviews = usePendingConnectionPreviews(overseerStub, offersPreview, workingChatId)
  const closedPreviews = pendingPreviews.filter(preview => previewKey(preview) !== shownPreview)

  // The workpieces' tabs, in order, then the log's, then a background agent's. A worktree has only
  // its code, its own tab.
  const paneTabKeys: string[] = [
    ...openTabs.filter(key => {
      const tab = parseWorkpieceTabKey(key)
      const workpiece = tab && visibleWorkpieces.find(w => w.id === tab.id)
      return !!workpiece && (tab.view === null || workpiece.type === 'gadget')
    }),
    ...actionsTabOpen ? [ACTIONS_TAB] : [],
    ...agentTab !== null ? [AGENT_TAB] : [],
  ]
  const activePaneTab = !paneOpen ? null
    : showingAgent ? AGENT_TAB
    : showingActivity ? ACTIONS_TAB
    : shownWorkpieceTab

  // Leaving the page's gadget, with no chat to fall back to, is leaving for the project's page.
  const leaveGadget = () => navigate({
    to: '/workspace/$id',
    params: { id: id! },
    search: (prev: Record<string, unknown>) => ({ ...withWorkpiece(prev, undefined), chat: undefined, agent: undefined }),
  })

  // Closes the pane and forgets its tabs; for a gadget shown without a chat, or a new chat's
  // composer opened beside one, leaves the gadget for the project's page.
  const closePane = () => {
    if (connectionPreview && showingLog) dismissConnectionPreview(connectionPreview)
    setConnectionPreview(null)
    setActionsTabOpen(false)
    setAgentTab(null)
    setOpenTabs([])
    setChatHidden(false)
    setWorkspaceVisibility('closed')
    if (gadgetOnly || chatBeside) {
      setChatBesideFor(null)
      leaveGadget()
    }
  }

  // Closes the log's tab (and the preview it shows), going to a workpiece's tab if one is open.
  const closeActivityTab = () => {
    // Only a preview being shown is closed: one left behind for an app is not dismissed with it.
    if (connectionPreview && showingLog) dismissConnectionPreview(connectionPreview)
    setConnectionPreview(null)
    setActionsTabOpen(false)
    if (!showingLog) return
    const remaining = paneTabKeys.filter(key => key !== ACTIONS_TAB)
    if (remaining.length === 0) {
      closePane()
      return
    }
    const selected = selectedWorkpieceIdRef.current
    selectPaneTab(selected !== null && remaining.includes(String(selected)) ? String(selected) : remaining[remaining.length - 1])
  }

  // Closes the background agent's tab, going to another tab if one is open.
  const closeAgentTab = () => {
    setAgentTab(null)
    if (!showingAgent) return
    const remaining = paneTabKeys.filter(key => key !== AGENT_TAB)
    if (remaining.length === 0) {
      closePane()
      return
    }
    const selected = selectedWorkpieceIdRef.current
    selectPaneTab(selected !== null && remaining.includes(String(selected)) ? String(selected) : remaining[remaining.length - 1])
  }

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
  // Likewise a chat, from the title bar's menu.
  const [chatToDelete, setChatToDelete] =
    useState<{ workspaceId: string, chatId: number, title: string } | null>(null)

  useEffect(() => {
    setChatChanges(undefined)
    setChatsWithChanges([])
    setLiveRows(undefined)
    setStreamingActiveFileState(null)
    setSelectedChatProposedWorkpieces([])
    setSelectedChatForked(false)
    setWorkspaceView(getStoredWorkspaceView(id))
    selectedWorkpieceIdRef.current = null
    setConnectionPreview(null)
    setActionsTabOpen(false)
    setAgentTab(null)
    setOpenTabs([])
    setTabbedKey(null)
    setRequestedWorkpiece(null)
    setChatHidden(false)
    setChatBesideFor(null)
    setRenamingCrumb(null)
    setRenamingTab(null)
    setConsoleHistory([])
    openedWorkpieceParamRef.current = null
    setWorkpieces(new Map())
    setWorkpiecesReady(false)
    knownWorkpieceIdsRef.current = null
    turnOutputRef.current = null
    setGadgetToDelete(null)
    setChatToDelete(null)
    forgetPaneFocus()
    forgetPreviewFocus()
    setResetWorkspaceId(id)
  }, [id, forgetPaneFocus, forgetPreviewFocus])

  // ?showChat (a notification's "Open task") asks to see the chat, not merely select it: full-screen
  // preview covers it, and so does a pane the chat was hidden behind. Declared after the reset
  // above, so arriving from another workspace beats its stored view; dropped once honoured, so the
  // next request for the same chat works too.
  useEffect(() => {
    if (!showChatParam) return
    exitGadgetFullscreen()
    setChatHidden(false)
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => ({ ...prev, showChat: undefined }),
      replace: true,
    })
  }, [showChatParam, id, navigate, exitGadgetFullscreen])

  // ?showActions (the sidebar's "Pending actions") opens the action log on what waits, and is then
  // dropped like ?showChat. Declared after the reset above for the same reason.
  useEffect(() => {
    if (!showActionsParam) return
    exitGadgetFullscreen()
    openActivity('review')
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => ({ ...prev, showActions: undefined }),
      replace: true,
    })
  }, [showActionsParam, id, navigate, exitGadgetFullscreen, openActivity])

  // Notifications and read receipts apply only to the chat on screen, not one covered by a
  // full-screen preview or hidden behind the pane.
  useEffect(() => {
    if (!chatRendered || isGadgetFullscreen || shownChatId === null || !chatShown) return
    return reportVisibleChat(() => ({ workspaceId: id!, chatId: shownChatId }))
  }, [chatRendered, isGadgetFullscreen, shownChatId, id, chatShown])

  // ── the workspace's chats ────────────────────────────────────────────────────
  const [chatTokens] = useState(() => new ChatTokenIndex())
  // Whether each of the workspace's chats is a spawned agent's, once ChatInterface has listed
  // them. Read through the ref, which is current at once: a gadget opening a spawned agent's chat
  // can find its token in the same report that first lists the chat, and must then open it as
  // one. The key only re-runs what depends on the kinds.
  const spawnedByChatIdRef = useRef<ReadonlyMap<number, boolean> | null>(null)
  const [chatKindsKey, setChatKindsKey] = useState<string | null>(null)
  const reportOpenProject = useReportOpenProject()
  // As the sidebar shows the workspace: a project (titled as the sidebar titles it), or a chat in
  // no project. Neither while the sidebar's model is still loading.
  const { model: sidebarModel, loading: sidebarLoading } = useSidebarData()
  const projectEntry = [...sidebarModel.pinned, ...sidebarModel.projects]
    .find(entry => entry.workspace.id === id)
  const looseEntry = sidebarModel.chats.find(entry => entry.workspace.id === id)
  const projectTitle = projectEntry?.title
  const handleChatListChange = useCallback((chats: readonly AiChatMetadata[]) => {
    if (id) setChatListOf({ workspaceId: id, chats })
    const spawnedByChatId = new Map(chats.map(chat => [chat.id, !!chat.spawnerName] as const))
    spawnedByChatIdRef.current = spawnedByChatId
    setChatKindsKey([...spawnedByChatId].map(([chatId, spawned]) => `${chatId}${spawned ? 's' : ''}`)
      .toSorted().join())
    chatTokens.update(new Map(chats.flatMap(chat =>
      chat.chatToken === undefined ? [] : [[chat.chatToken, chat.id] as const])))
  }, [chatTokens, id])
  // The sidebar lists the open project's chats, its runs and its background agents, those with no
  // run yet included, and its menu counts the actions waiting here.
  useEffect(() => {
    if (id && chatList) {
      reportOpenProject(id, chatList,
        spawners.map(spawner => ({ id: spawner.id, name: spawner.config.displayName })), pendingActionCount)
    }
  }, [id, chatList, spawners, reportOpenProject, pendingActionCount])
  const isSpawnedChat = (chatId: number) => spawnedByChatIdRef.current?.get(chatId) === true
  // Forgotten on leaving the workspace, before the next one's ChatInterface reports its own.
  useEffect(() => () => {
    spawnedByChatIdRef.current = null
    setChatKindsKey(null)
    if (id) reportOpenProject(id, null)
  }, [id, reportOpenProject])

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

  // A chat in no project has nothing else to show on its workspace's bare address, so that opens
  // its latest chat, keeping `chat` in the URL for the sidebar to highlight. A project's bare
  // address is its new-chat composer.
  const latestChatId = chatList
    ?.filter(chat => !chat.spawnerName)
    .reduce<AiChatMetadata | undefined>((latest, chat) =>
      latest === undefined || chat.lastActive > latest.lastActive ? chat : latest, undefined)?.id
  // Only once the sidebar has loaded: while it loads, a project can pass for a loose chat.
  const opensLatestChat = composerOnly && !sidebarLoading && looseEntry !== undefined && latestChatId !== undefined
  useEffect(() => {
    if (!opensLatestChat || latestChatId === undefined) return
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => ({ ...prev, chat: latestChatId }),
      replace: true,
    })
  }, [opensLatestChat, latestChatId, navigate, id])

  // ── navigation helper ────────────────────────────────────────────────────────
  // A spawned agent's chat opens over the working chat, which the gadget pane goes on showing,
  // and Back from it returns there. Any other chat replaces the working chat; null with no agent's
  // chat shown leaves for the project's new-chat composer.
  const navigateToChat = useCallback(
    (chatId: number | null, options?: { replace?: boolean }) => {
      const overWorkingChat = chatId !== null ? isSpawnedChat(chatId) : agentChatId !== null
      const nextWorkingChatId = overWorkingChat ? workingChatId : chatId
      const nextAgentChatId = overWorkingChat ? chatId : null
      // Draft apps can only be previewed from their creating conversation; worktrees are theirs
      // for life.
      const pendingChatId = selectedWorkpieceSummary?.chatId
      const leavingPendingApp = pendingChatId !== undefined &&
        pendingChatId !== nextWorkingChatId && pendingChatId !== nextAgentChatId
      if (leavingPendingApp && workspaceView?.mode !== 'activity') setWorkspaceView({ mode: 'chat' })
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
  // app tab, or the gadget is full screen.
  const gadgetPaneShown = isGadgetFullscreen || paneShowsWorkpiece
  const shownGadget = {
    workspaceId: id,
    gadgetId: selectedGadgetId,
    onScreen: activeTab === 'app' && gadgetPaneShown,
  }
  const shownGadgetRef = useRef(shownGadget)
  shownGadgetRef.current = shownGadget
  const showChat = (chatId: number) => {
    exitGadgetFullscreen()
    setChatHidden(false)
    navigateToChat(chatId)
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

  // ── resize handle ─────────────────────────────────────────────────────────────
  //
  // Pointer capture keeps resizing reliable when dragging across the gadget iframe.
  const handleResizePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      setIsResizing(true)
    },
    [],
  )
  const handleResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
      setChatWidth(chatWidthAtPointer(e, dockedRailWidthRef.current))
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
        : chatWidthAtPointer(e, dockedRailWidthRef.current)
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
      update => {
        setWorkpieces(update)
        setWorkpiecesVersion(version => version + 1)
      },
      initial => {
        setWorkpieces(initial)
        setWorkpiecesVersion(version => version + 1)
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
  // When the agent starts editing a gadget other than the selected one, switch the selection to
  // it, unless the user picked a workpiece themselves during this turn. A worktree is followed only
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
    if (targetSummary.type === 'worktree' && !paneShowsWorkpiece) return
    navigate({
      to: '/workspace/$id',
      params: { id: id! },
      search: (prev: Record<string, unknown>) => withWorkpiece(prev, target.workpieceId),
      replace: true,
    })
  }, [streamingActiveFile, selectedWorkpieceId, visibleWorkpieces, paneShowsWorkpiece, navigate, id])

  // ── opening workpieces ─────────────────────────────────────────────────────────
  // Opens `tab`, by default the workpiece's app, or a worktree's code since that is all it has, in
  // the view's own tab.
  const openWorkpiece = useCallback((workpieceId: WorkpieceId, tab?: RightTab) => {
    if (isAgentActive) userPickedWorkpieceThisTurnRef.current = true
    const picked = workpieces.get(workpieceId)
    const view = picked?.type === 'worktree' ? 'code' : tab ?? primaryView(picked?.type)
    // Picking a workpiece is a deliberate move to its view, so the turn must not pull the tab
    // back.
    handleTabSelect(view)
    setWorkspaceVisibility('open', workpieceId)
    // Picked, it has a tab, even one closed while the URL still named it.
    const key = workpieceTabKey(workpieceId, view, picked?.type)
    setOpenTabs(tabs => tabs.includes(key) ? tabs : [...tabs, key])
    if (workpieceId !== selectedWorkpieceIdRef.current && picked) setRequestedWorkpiece(workpieceId)
    setRailOverlayOpen(false)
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

  // A tab of the pane's strip, picked: the log's, an agent's, or a workpiece's view.
  const selectPaneTab = (key: string) => {
    if (key === ACTIONS_TAB) {
      showActivityTab()
      return
    }
    if (key === AGENT_TAB) {
      if (agentTab !== null) openAgent(agentTab)
      return
    }
    const tab = parseWorkpieceTabKey(key)
    if (tab) openWorkpiece(tab.id, tab.view ?? primaryView(workpieces.get(tab.id)?.type))
  }

  // Closing the active tab moves to its neighbour; closing the last closes the pane.
  const closePaneTab = (key: string) => {
    if (key === ACTIONS_TAB) {
      closeActivityTab()
      return
    }
    if (key === AGENT_TAB) {
      closeAgentTab()
      return
    }
    setOpenTabs(openTabs.filter(tab => tab !== key))
    if (key !== activePaneTab) return
    const index = paneTabKeys.indexOf(key)
    const remaining = paneTabKeys.filter(other => other !== key)
    const next = remaining[Math.min(index, remaining.length - 1)]
    if (next === undefined) closePane()
    else selectPaneTab(next)
  }

  // The workspace shown, for an answer that comes after it may have changed.
  const workspaceRef = useRef(id)
  // How many gatekeepers have been opened from the rail, for an answer that comes after a later one was.
  const gatekeeperOpens = useRef(0)
  workspaceRef.current = id
  // How many focus chips have been opened, for an answer that comes after a later one was.
  const focusOpens = useRef(0)

  // The preview a sent message's focus chip was on, at its spot.
  const openPreviewFocus = async (focus: TitledFocus) => {
    // Not reached yet, which is not the preview gone.
    if (!overseerStub) return
    const opened = focusOpens.current
    const preview = await previewAt(
      focus, connectionPreview ? [connectionPreview, ...pendingPreviews] : pendingPreviews,
      () => offersPreview(overseerStub, { gatekeeperId: focus.gadgetId }),
    ).catch(() => undefined)
    // The answer is of the workspace asked, and another numbers its connections from the same
    // start; and the pane is the last chip's to send.
    if (workspaceRef.current !== id || focusOpens.current !== opened) return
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

  // ── renames ───────────────────────────────────────────────────────────────────
  const renameProject = async (title: string) => {
    if (!overseer) return
    try {
      await overseer.stub.setTitle(title)
      updateTitle(title)
    } catch {
      toasts.add({ title: 'Failed to rename project', variant: 'error' })
    }
  }
  // The chat list's subscription delivers the new title.
  const renameChat = (chatId: number, title: string) => {
    overseer?.stub.setChatTitle(chatId, title).catch((err: unknown) => {
      console.error('Failed to rename chat:', err)
      toasts.add({ title: 'Failed to rename chat', variant: 'error' })
    })
  }

  const togglePin = () => {
    const workspace = (projectEntry ?? looseEntry)?.workspace
    if (!workspace) return
    authenticatedApi.setWorkspacePinned(workspace.id, !workspace.pinned).catch((err: unknown) => {
      console.error('Failed to pin workspace:', err)
      toasts.add({ title: workspace.pinned ? 'Failed to unpin' : 'Failed to pin', variant: 'error' })
    })
  }

  // ── back ──────────────────────────────────────────────────────────────────────
  const handleGoToWorkspaces = () => {
    navigate({ to: '/workspaces' })
  }

  // ── delete ────────────────────────────────────────────────────────────────────
  const [isDeleting, setIsDeleting] = useState(false)

  const handleDeleteChatConfirm = async () => {
    if (!overseer || !chatToDelete) return
    const { chatId } = chatToDelete
    setIsDeleting(true)
    try {
      await overseer.stub.deleteChat(chatId)
      navigate({
        to: '/workspace/$id',
        params: { id: id! },
        search: (prev: Record<string, unknown>) => ({
          ...prev,
          chat: typeof prev.chat === 'number' && prev.chat !== chatId ? prev.chat : undefined,
          agent: typeof prev.agent === 'number' && prev.agent !== chatId ? prev.agent : undefined,
        }),
        replace: true,
      })
    } catch (err) {
      console.error('Failed to delete chat:', err)
      toasts.add({ title: 'Failed to delete chat', variant: 'error' })
    } finally {
      setIsDeleting(false)
      setChatToDelete(null)
    }
  }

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
  // Gone if it was deleted while shared (or still a provisional chat draft), which closes its dialog.
  const sharedGadget = sharedGadgetId === null
    ? undefined
    : allGadgets.find(g => g.id === sharedGadgetId && g.chatId === undefined)

  // Where a report filed from this editor says its reporter was. The chat is the one shown, a
  // spawned agent's when one is open over the working chat. A worktree is not a gadget, so with
  // one open the report names none.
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
          <p className="text-sm text-kumo-subtle">Loading…</p>
        </div>
        {observerConfigModal}
      </div>
    )
  }

  // ── "use"-role collaborators get the gadget alone, under its own title bar ──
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
          projectTitle={projectTitle}
          authenticatedApi={authenticatedApi}
          currentUserId={userInfo?.id ?? null}
        />
        {observerConfigModal}
      </>
    )
  }

  // ── the title bar ─────────────────────────────────────────────────────────────
  const shownChat = chatMetadataOf(shownChatId)
  const shownBranch = shownChat && branchStateOf(
    shownChat,
    chatChanges?.chatId === shownChatId ? chatChanges.codeBase : shownChat.codeBase,
    workpieces,
  )
  const workspaceEntry = projectEntry ?? looseEntry
  // A crumb's key names what it renames, so a field left open across a navigation closes rather
  // than renaming whatever is shown next.
  const crumbs: Crumb[] = []
  if (looseEntry === undefined) {
    crumbs.push({
      key: 'project', title: projectTitle ?? metadata.title, label: 'project',
      action: { kind: 'rename', onRename: title => { void renameProject(title) } },
    })
  }
  if (agentChatId !== null) {
    if (workingChatId !== null) {
      crumbs.push({
        key: 'working', title: chatMetadataOf(workingChatId)?.title || 'Chat', label: 'chat',
        action: { kind: 'open', onOpen: () => navigateToChat(null) },
      })
    }
    crumbs.push({
      key: `chat:${agentChatId}`, title: shownChat?.title || 'Run', label: 'run',
      action: { kind: 'rename', onRename: title => renameChat(agentChatId, title) },
    })
  } else if (workingChatId !== null) {
    crumbs.push({
      key: `chat:${workingChatId}`, title: shownChat?.title || 'Untitled chat', label: 'chat',
      action: { kind: 'rename', onRename: title => renameChat(workingChatId, title) },
    })
  } else {
    crumbs.push({ key: 'new', title: 'New chat', label: 'chat', action: { kind: 'none' } })
  }

  const openDetails = () => {
    if (railFits) detailsRail.onOpenChange(true)
    else setRailOverlayOpen(true)
  }
  if (!railShown && projectReveal !== 0) setProjectReveal(0)
  const openProjectDetails = () => {
    setProjectReveal(n => n + 1)
    openDetails()
  }
  const others = othersHere(presence, userInfo?.id ?? null)

  // A new chat beside the gadget on screen, which its composer offers as the message's focus.
  const openChatBeside = () => {
    if (selectedWorkpieceId !== null) setWorkspaceVisibility('open', selectedWorkpieceId)
    onWorkpieceSelected()
    setChatHidden(false)
    setChatBesideFor(urlWorkpieceId)
  }

  // At the right end of the page's top row, over the rail's column.
  const railToggle = railAllowed && (
    <TitleBarButton
      label={railShown ? 'Hide details' : 'Show details'}
      pressed={railShown}
      onClick={() => railFits ? detailsRail.onOpenChange(!detailsRail.open) : setRailOverlayOpen(open => !open)}
      {...{ [RAIL_TOGGLE_ATTRIBUTE]: '' }}
    >
      <SidebarSimple size={16} mirrored />
    </TitleBarButton>
  )
  // What the page's top row shows of the workspace, in the chat's title bar or, with no chat
  // shown, at the end of the pane's tabs.
  const workspaceStatus = (
    <>
      {showWorkspaceReconnecting && <ReconnectingChip />}
      <ClosedPreviewsMenu previews={closedPreviews} onOpen={pickConnectionPreview} />
      <ExpiredGatekeepersButton />
      <TitlePresence
        others={others}
        authenticatedApi={authenticatedApi}
        onOpen={railAllowed ? openProjectDetails : undefined}
      />
    </>
  )

  // The workspace's own menu (rename, pin, share, pending actions, notifications, delete) is its
  // row's in the sidebar; the title bar is the chat's.
  const titleBar = (
    <TitleBar
      breadcrumb={<Breadcrumb crumbs={crumbs} editing={renamingCrumb} onEditingChange={setRenamingCrumb} />}
      afterBreadcrumb={shownChatId !== null && (
        <ChatActionsMenu
          overseer={overseer.stub}
          workspaceId={id!}
          chatId={shownChatId}
          notificationsRequireParticipation={shownChat?.notificationsRequireParticipation === true}
          report={reportContext}
          onRename={() => setRenamingCrumb(`chat:${shownChatId}`)}
          onDelete={() => setChatToDelete({
            workspaceId: id!, chatId: shownChatId, title: shownChat?.title || 'Untitled chat',
          })}
        />
      )}
      trailing={(
        <>
          {workspaceStatus}
          {paneOpen && (
            <TitleBarButton label="Hide chat" onClick={() => setChatHidden(true)}>
              <ArrowLineLeft size={16} />
            </TitleBarButton>
          )}
          {railToggle}
        </>
      )}
    />
  )

  // ── the details rail ──────────────────────────────────────────────────────────
  const paneWorkpieceId = paneShowsWorkpiece ? selectedWorkpieceId : null
  const gadgetTitleOf = (gadgetId: WorkpieceId) => workpieces.get(gadgetId)?.title
  const waitingRunIds = new Set(pendingActions.flatMap(entry => entry.chatId === undefined ? [] : [entry.chatId]))
  const railContent = (
    <>
      <ProjectCard
        sharing={sharing}
        kind={looseEntry !== undefined ? 'chat' : 'project'}
        owner={metadata.owner}
        currentUser={userInfo}
        // Nobody until whoami() answers, so the user is never shown as someone else.
        others={others}
        gadgetTitleOf={gadgetTitleOf}
        authenticatedApi={authenticatedApi}
        restricted={metadata.containsRestrictedData === true}
        ownerInvitesOnly={metadata.ownerInvitesOnly === true}
        storageBytes={metadata.storageBytes}
        totalCost={metadata.totalCost}
        pinned={workspaceEntry ? workspaceEntry.workspace.pinned === true : undefined}
        revealSignal={projectReveal}
        onTogglePin={togglePin}
        onOpenSharing={openShareModal}
      />
      {shownChat && shownBranch && (
        <BranchCard
          chat={shownChat}
          state={shownBranch}
          workpieces={workpieces}
          visibleIds={new Set(visibleWorkpieces.map(w => w.id))}
          spawners={spawners}
          currentId={paneWorkpieceId}
          onOpenCode={handleOpenWorkpieceCode}
          onOpenWorkpiece={handleSelectWorkpiece}
          onOpenAgent={openAgent}
          onOpenActions={() => {
            setRailOverlayOpen(false)
            openActivity('review')
          }}
        />
      )}
      <GadgetsCard
        publicApi={publicApi}
        gadgets={visibleGadgets}
        currentId={paneWorkpieceId}
        agentEditingId={streamingActiveFile?.workpieceId ?? null}
        hookedGadgetIds={hookedGadgetIds}
        waitingByGadget={waitingByGadget}
        onOpen={handleSelectWorkpiece}
        onOpenCode={handleOpenWorkpieceCode}
        onDelete={requestGadgetDeletion}
      />
      <GatekeepersCard
        overseer={overseer.stub}
        authenticatedApi={authenticatedApi}
        gadgets={visibleGadgets}
        chatId={workingChatId}
        isWorkpiece={workpieceId => workpieces.has(workpieceId)}
        version={bindingsVersion}
        currentId={panePreview?.gatekeeperId ?? null}
        onOpen={gatekeeper => {
          setRailOverlayOpen(false)
          // A gatekeeper with no UI of its own (a model, say) opens where it is bound instead.
          const boundIn = gatekeeper.bindings[0]?.gadgetId
          // The answer stands only for the workspace asked about, and for the latest row picked.
          const opened = ++gatekeeperOpens.current
          const askedInChat = workingChatId
          offersPreview(overseer.stub, { gatekeeperId: gatekeeper.id }).then(offer => {
            if (workspaceRef.current !== id || gatekeeperOpens.current !== opened ||
                workingChatIdRef.current !== askedInChat) return
            if (offer) pickConnectionPreview({ gatekeeperId: gatekeeper.id, title: gatekeeper.title, iconUrl: offer.iconUrl })
            else if (boundIn !== undefined) openWorkpiece(boundIn, 'connections')
          }, () => toasts.add({ title: 'That gatekeeper is no longer available', variant: 'info' }))
        }}
      />
      <WorktreesCard
        worktrees={visibleWorktrees}
        currentId={paneWorkpieceId}
        agentEditingId={streamingActiveFile?.workpieceId ?? null}
        onOpen={handleSelectWorkpiece}
      />
      <ActionsCard
        waiting={pendingActions}
        staged={metadata.stagedActions ?? 0}
        currentView={showingLog && !panePreview ? activityView : null}
        gadgetTitleOf={gadgetTitleOf}
        onOpen={view => {
          setRailOverlayOpen(false)
          openActivity(view)
        }}
      />
      <HooksCard
        overseer={overseer.stub}
        hooks={hooks}
        gadgetTitleOf={gadgetTitleOf}
        onOpenGadget={handleSelectWorkpiece}
        onChanged={() => setHooksVersion(version => version + 1)}
      />
      <BackgroundAgentsCard
        spawners={spawners}
        chats={chatList ?? []}
        waitingRunIds={waitingRunIds}
        gadgetTitleOf={gadgetTitleOf}
        currentId={showingAgent ? agentTab : null}
        onOpen={openAgent}
      />
      {shownChat && <ContextCard chat={shownChat} />}
    </>
  )
  const shownAgent = agentTab !== null ? spawners.find(spawner => spawner.id === agentTab) : undefined

  // ── the workpiece pane ────────────────────────────────────────────────────────
  // The menu of a gadget's tab, whichever view it shows. What needs the gadget open (export,
  // publishing, an update from its blueprint) waits for the tab to be in front, which opening the
  // menu brings it to.
  // Another view of the gadget shown stays where the page is (a run's chat over the working chat,
  // a workpiece the URL doesn't name yet), only changing the tab; another gadget's is opened.
  const openGadgetView = (gadgetId: WorkpieceId, view: WorkpieceView) => {
    if (gadgetId !== selectedWorkpieceId || !paneShowsWorkpiece) {
      openWorkpiece(gadgetId, view)
      return
    }
    // Picked during a turn, it holds against the agent's edits to another gadget, as openWorkpiece's.
    if (isAgentActive) userPickedWorkpieceThisTurnRef.current = true
    handleTabSelect(view)
    const key = workpieceTabKey(gadgetId, view, 'gadget')
    setOpenTabs(tabs => tabs.includes(key) ? tabs : [...tabs, key])
  }
  const gadgetMenu = (key: string, summary: GadgetSummary, view: WorkpieceView): PaneTab['menu'] => {
    const open = summary.id === selectedGadgetId && selectedGadgetStub !== null
    // An upstream that names no blueprint records that the gadget was built from scratch, so there
    // is no blueprint whose update it could sensibly take. No upstream at all is different: the
    // gadget's origin is unknown, or this is a "use" collaborator's view, which is not told.
    const fromScratch = summary.upstream !== undefined && summary.upstream.blueprintId === undefined
    return {
      label: `Actions for ${summary.title}`,
      items: (
        <GadgetMenuItems
          view={view}
          onOpenView={other => openGadgetView(summary.id, other)}
          share={{ allowed: summary.chatId === undefined, onShare: () => openShareModal(summary.id) }}
          // Unavailable while an export runs, which a second one would only wait behind.
          exportMenu={open && !gadgetExport.exporting
            ? { items: gadgetExport.items, onOpenChange: gadgetExport.onOpenChange }
            : undefined}
          onFullscreen={() => {
            openGadgetView(summary.id, 'app')
            enterGadgetFullscreen()
          }}
          onClearConsole={view === 'console' ? () => setConsoleHistory([]) : undefined}
          draft={summary.chatId !== undefined || !open}
          blueprintUpdate={fromScratch ? undefined : {
            available: open && blueprintUpdateAvailable,
            // A gadget still pending in a chat has no committed code for an update to be merged into.
            allowed: open && summary.commitId !== undefined,
            onOpen: () => setBlueprintUpdateDialogOpen(true),
          }}
          onRename={() => setRenamingTab(key)}
          onPublish={() => setBlueprintModalOpen(true)}
          onDelete={() => requestGadgetDeletion(summary)}
        />
      ),
    }
  }

  const paneTabs: PaneTab[] = paneTabKeys.map(key => {
    if (key === AGENT_TAB) {
      return { key, title: shownAgent?.config.displayName ?? 'Background agent', icon: <Robot size={13} /> }
    }
    if (key === ACTIONS_TAB) {
      return panePreview || (!showingLog && connectionPreview)
        ? { key, title: (panePreview ?? connectionPreview)!.title, icon: <FileText size={13} /> }
        : { key, title: 'Actions', icon: <ListChecks size={13} /> }
    }
    const tab = parseWorkpieceTabKey(key)!
    const workpiece = visibleWorkpieces.find(w => w.id === tab.id)!
    const view = tab.view ?? primaryView(workpiece.type)
    const viewLabel = tab.view === null ? undefined : WORKPIECE_VIEWS.find(known => known.value === view)!.label
    return {
      key,
      title: viewLabel ? `${workpiece.title} · ${viewLabel}` : workpiece.title,
      icon: view === 'app' || tab.view === null ? <WorkpieceGlyph summary={workpiece} /> : VIEW_GLYPHS[view],
      badge: workpiece.type === 'gadget' && workpiece.chatId !== undefined ? 'draft' : undefined,
      renameTitle: workpiece.type === 'gadget' ? workpiece.title : undefined,
      menu: workpiece.type === 'gadget' ? gadgetMenu(key, workpiece, view) : undefined,
    }
  })

  // With no chat shown the pane's tabs are the page's top row, and take on the title bar's part.
  const paneIsTopRow = paneOpen && !chatShown
  const rail = railShown && (
    <DetailsRail
      placement={railDocked ? 'docked' : chatShown ? 'overlay-right' : 'overlay-left'}
      onDismiss={() => setRailOverlayOpen(false)}
    >
      {railContent}
    </DetailsRail>
  )

  // Kept mounted while closed, so the code view's client goes on holding the chat's unsent edits
  // and the content merging checks for conflicts; the gadget's UI runs only while shown. Closing
  // a view's tab only changes what is shown, so neither depends on the tabs.
  const pane = (
    <WorkpiecePane<ActivityView>
      strip={{
        tabs: paneTabs,
        activeKey: activePaneTab,
        renaming: renamingTab,
        onSelect: selectPaneTab,
        onClose: closePaneTab,
        onRename: (key, title) => {
          const tab = parseWorkpieceTabKey(key)
          if (tab) void handleRenameWorkpiece(tab.id, title)
        },
        onRenamingChange: setRenamingTab,
        leading: paneIsTopRow && <SidebarToggle />,
        trailing: (
          <>
            {paneIsTopRow && workspaceStatus}
            {paneIsTopRow && gadgetOnly && (
              <TitleBarButton label="Chat about this gadget" onClick={openChatBeside}>
                <ChatCircle size={16} />
              </TitleBarButton>
            )}
            {paneIsTopRow && !gadgetOnly && (
              <TitleBarButton label="Show chat" onClick={() => setChatHidden(false)}>
                <ArrowLineRight size={16} />
              </TitleBarButton>
            )}
            {paneIsTopRow && railToggle}
            <TitleBarButton label="Close pane" onClick={closePane}>
              <X size={14} />
            </TitleBarButton>
          </>
        ),
      }}
      views={showingLog && !panePreview
        ? ACTIVITY_TABS.map(tab => tab.value === 'review' ? { ...tab, count: pendingActionCount } : tab)
        : []}
      activeView={showingActivity ? activityView : null}
      onViewSelect={setActivityView}
    >
      {!chatShown && rail}
      {panePreview && previewPane.uiFocus && (
        <ConnectionPreviewPane
          key={`${previewKey(panePreview)} ${previewsCreated}`}
          overseer={overseer.stub}
          preview={panePreview}
          chat={workingChatId === null ? null : { id: workingChatId, forked: selectedChatForked }}
          focus={previewPane.uiFocus}
          onCreated={created => {
            setConnectionPreview(created)
            setPreviewsCreated(count => count + 1)
          }}
          restricted={metadata.containsRestrictedData === true}
        />
      )}
      {showingAgent && (shownAgent ? (
        <BackgroundAgentPane
          key={shownAgent.id}
          spawner={shownAgent}
          chats={chatList ?? []}
          pending={pendingActions}
          overseer={overseer.stub}
          workspaceId={id}
          restricted={metadata.containsRestrictedData === true}
          selectedChatId={shownChatId}
          gadgetTitleOf={gadgetTitleOf}
          onOpenRun={chatId => {
            setChatHidden(false)
            navigateToChat(chatId)
          }}
        />
      ) : (
        <div className="flex h-full items-center justify-center text-[13px] text-kumo-subtle">
          This background agent is gone.
        </div>
      ))}
      {showingLog && !panePreview && (
        <Activity
          overseer={overseer.stub}
          restricted={metadata.containsRestrictedData === true}
          view={activityView}
          onViewChange={setActivityView}
          autoApproval={autoApproval}
          chats={chatsWithChanges}
          onOpenChat={chatId => {
            setChatHidden(false)
            navigateToChat(chatId)
          }}
        />
      )}
      <div className={showingActivity ? 'hidden' : 'contents'}>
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
          {selectedGadgetStub && gadgetPaneShown ? (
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
          ) : selectedGadgetId === null && <NoGadgetPlaceholder />}
          {isGadgetFullscreen && <FullscreenExitHint />}
        </div>

        <div className={activeTab === 'code' ? 'h-full' : 'hidden'}>
          {selectedWorkpieceSummary ? (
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
              onChatContentChange={setChatContent}
            />
          ) : (
            <NoGadgetPlaceholder />
          )}
        </div>

        <div className={activeTab === 'connections' ? 'h-full overflow-auto' : 'hidden'}>
          {selectedGadgetStub && paneOpen ? (
            <Connections
              key={selectedGadgetId}
              overseer={overseer.stub}
              gadget={selectedGadgetStub}
              chatId={paneChatId ?? undefined}
              authenticatedApi={authenticatedApi}
              onConnectionsChange={() => setUiReloadTrigger(t => t + 1)}
              isVisible={activeTab === 'connections'}
              ownsWorkspace={!metadata.owner}
            />
          ) : selectedGadgetId === null && <NoGadgetPlaceholder />}
        </div>

        {paneOpen && activeTab === 'console' && <ConsoleTab entries={consoleHistory} />}
        {paneOpen && activeTab === 'commits' && selectedGadgetSummary && (
          <CommitsTab overseer={overseer.stub} commitId={selectedGadgetSummary.commitId} />
        )}
      </div>
    </WorkpiecePane>
  )

  const storageBanner = metadata.storageBytes !== undefined && (
    <WorkspaceStorageBanner storageBytes={metadata.storageBytes} />
  )

  // Columns, left to right: the chat (under its title bar, with the details rail beside it), the
  // divider, and the pane, whose tabs are its top row, as tall as the title bar.
  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-kumo-base">
      {!chatShown && storageBanner}

      <div ref={observeBody} className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* The chat stays mounted while hidden: it lists the workspace's chats for the sidebar
            and reports what the page follows (the branch, the agent's edits). */}
        <div
          className={`min-h-0 min-w-0 flex-col ${chatShown ? 'flex' : 'hidden'} ${paneOpen ? 'shrink-0' : 'flex-1'}`}
          style={paneOpen ? { width: shownChatWidth } : undefined}
        >
          {chatShown && titleBar}
          {chatShown && storageBanner}
          <div className="relative flex min-h-0 flex-1">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <ChatInterface
              key={id}
              workspaceId={id}
              overseer={overseer.stub}
              restricted={metadata.containsRestrictedData === true}
              modeReadOnly={isUseOnly}
              ownsWorkspace={!metadata.owner}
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
              // The title bar titles the chat, and the sidebar lists and opens the chats.
              chrome="none"
              projectTitle={projectTitle}
              onChatListChange={handleChatListChange}
              onAgentActiveChange={handleAgentActiveChange}
              autoApproval={autoApproval}
              onViewActivity={openActivity}
              connectionPreviews={{ offered: pendingPreviews, onOpen: pickConnectionPreview }}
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
            {chatShown && rail}
          </div>
        </div>

        {paneOpen && chatShown && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize chat"
            className="relative z-10 w-px flex-shrink-0 cursor-col-resize touch-none overflow-visible bg-kumo-line"
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizePointerUp}
          >
            {/* Widened only to the right: the chat's scrollbar sits just left of the handle. */}
            <div className="absolute inset-y-0 left-0 -right-3" />
          </div>
        )}

        <div className={paneOpen ? 'min-w-0 flex-1' : 'hidden'}>{pane}</div>
      </div>

      {/* Share modal. Kept mounted while closed, so an invite still in flight reports back when
          it is reopened; keyed by what it shares, so nothing carries over between targets. */}
      {(sharedGadgetId === null || sharedGadget) && (
        <ShareModal
          key={`${metadata.id}:${sharedGadgetId ?? 'workspace'}`}
          open={shareModalOpen}
          onClose={() => {
            setShareModalOpen(false)
            setSharingVersion(version => version + 1)
          }}
          overseer={overseer.stub}
          metadata={metadata}
          target={sharedGadget
            ? { kind: 'gadget', gadgetId: sharedGadget.id, title: sharedGadget.title }
            : { kind: 'workspace' }}
          chatOutsideProject={looseEntry && { title: looseEntry.title }}
          currentUser={userInfo}
          authenticatedApi={authenticatedApi}
          // Of the workspace the deletion was started in, which may no longer be the one shown.
          onConnectionDeleted={gatekeeperId => connectionGoneRef.current(id, gatekeeperId)}
        />
      )}
      {/* Saving an export to a connected account, asked from a gadget tab's menu. */}
      {gadgetExport.dialog}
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
            // The proposal is in the chat, with whatever the agent says of it, and so is the
            // way to merge it.
            setChatHidden(false)
            navigateToChat(chatId)
          }}
        />
      )}

      <DeleteConfirmationDialog
        open={chatToDelete !== null && chatToDelete.workspaceId === id}
        title="Delete chat?"
        description={<>Delete <span className="font-medium text-kumo-default">{chatToDelete?.title}</span>? Its pending actions are rejected. You can&apos;t undo this.</>}
        isDeleting={isDeleting}
        onOpenChange={open => { if (!open) setChatToDelete(null) }}
        onConfirm={handleDeleteChatConfirm}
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
