import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { actedThrough } from '@/aside/asideItems'
import { useSharedChatLibrary } from '@/aside/ChatLibraryContext'
import { usePendingConnectWarnings } from '@/connections/connectAccessWarning'
import { useConnectionCapabilities } from '@/connections/useConnectionPreviews'
import {
  AGENT_SPAWNER_CONNECTION_ID,
  AI_MODEL_CONNECTION_ID,
  type ChatMode,
} from '@gadgets/workshop-shared/api'
import { useReducedMotion } from '@gadgets/ui'
import { AssistantDraft } from '@/blocks/AssistantMessage'
import { AssistantPresence, MASCOT_LEAVE_MS } from '@/blocks/AssistantPresence'
import { appPinSource } from '@/blocks/pinDrag'
import { ChatHeader } from '@/blocks/ChatHeader'
import { Composer, type ComposerHandle } from '@/blocks/Composer'
import type { ComposerCommand } from '@/blocks/composerCommand'
import type { ComposerConnection } from '@/blocks/ComposerConnectionLines'
import type { DraftFocus } from '@/blocks/composerDraft'
import { AddConnection, type AddedConnection } from '@/connections/AddConnection'
import { connectionsSeen } from '@/aside/asideItems'
import { useWorkspaceConnections } from '@/connections/useWorkspaceConnections'
import { actionServiceOf } from '@/connections/workspaceConnections'
import type { AddableService } from '@/connections/connectionChoices'
import type { CreationAction } from '@/connections/ApproveCreation'
import { InteractionDock, type InteractionDockItem } from '@/blocks/InteractionDock'
import { KeepChangesCard } from '@/blocks/KeepChangesCard'
import { LiveRows } from '@/blocks/LiveRows'
import { LiveTurn } from '@/blocks/LiveTurn'
import { MessageBubble } from '@/blocks/MessageBubble'
import { MessageList, type MessageListHandle } from '@/blocks/MessageList'
import { UserMessage } from '@/blocks/UserMessage'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useHandler } from '@/hooks/useHandler'
import { useThinkingDisplay } from '@/hooks/useThinkingDisplay'
import type { ThinkingDisplay } from '@/prefs/thinkingDisplay'
import { ChatLayout } from '@/layouts/ChatLayout'
import { chatDraftKey } from '@/prefs/keptDrafts'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { OutOfCredits } from '@/settings/OutOfCredits'
import { messageOf } from '@/settings/useAttempt'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import { WorkspaceStorageNotice } from '@/workspaces/WorkspaceStorageNotice'
import { useWorkspaceLooks } from '@/workspaces/useWorkspaceLooks'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { ChatItemView, type ChatItemHandlers } from './ChatItemView'
import { continuesRun, EMPTY_FEED, outOfCreditsAt, type ActionItem, type AssistantItem, type ChatItem, type ItemFocus, type MessagePart, type OutputItem, type TraceEntry, type WorkEntry } from './chatItems'
import { cardShownKeys, isCardExpanded } from './cardShown'
import { DisclosureStore, useOpenKeys } from './DisclosureStore'
import { askedActions, keepChangeLines, keepReason, keptActions } from './keepChanges'
import { bindingKey, useBindingTitles } from './useBindingTitles'
import { useGadgetTitles, type GadgetTitle } from './useGadgetTitles'
import type { ProposedChanges } from './proposedChanges'
import type { KeepAsk } from './ChatSession'
import { ChatStatusLine } from './ChatStatusLine'
import { ComposerMenu } from './ComposerMenu'
import { describeModelProblem, useDefaultModel } from './useDefaultModel'
import { slashRequestFor, missingCommand } from './slashCommands'
import { useChatCommands } from './useChatCommands'
import { withCapsules } from './capsules'
import { THINKING, WRITING } from './statusWords'
import { useLinkConnections } from './useLinkConnections'
import { startWithFormat, type StartFormat } from './startWithFormat'
import { useComposerOffers } from './useComposerOffers'
import { useDraftUploads } from './useDraftUploads'
import { useViewing } from './useViewing'
import { canShowFocus, focusIconsOf, messageFocusOf, offersUpToNow } from './viewing'
import { useLibrary } from '@/library/OutputsFeedContext'
import { ConnectResource } from '@/connections/SetUpConnection'
import { useChatSession } from './useChatSession'
import { useOpenNewOutputs } from './useOpenNewOutputs'
import { useCapturedLogs } from './useCapturedLogs'
import { firstMessageOf } from './firstMessage'
import { CapturedLogsChip } from '@/blocks/CapturedLogsChip'

export type ChatPaneProps = {
  workspaceId: string
  chatId: number
  /** The title to show until the chat's own arrives, e.g. from the list it was opened from. */
  initialTitle?: string
  /** Goes to the page of the workspace the chat is in. */
  onOpenWorkspace: () => void
  /** Goes to the page of the agent whose run the chat is, by its key. */
  onOpenAgent?: (agentKey: string) => void
  /** Opens the chat's settings, from its title. */
  onOpenSettings?: () => void
  /** At the far end of its header: the library's button, to show what its workspace has made beside it (`LibraryPicker`). */
  headerEnd?: ReactNode
  /**
   * What the chat leaves to whoever can do it: opening a file or an output, which is for whoever
   * lays out the page it opens beside, and what this app cannot do itself yet. Left out, the chat
   * says so when asked. Keep each stable, or every row renders again.
   */
  onOpenAttachment?: ChatItemHandlers['onOpenAttachment']
  onOpenOutput?: ChatItemHandlers['onOpenOutput']
  /** Shows what a connection reaches beside the chat, or the one item of it, as its service draws it. */
  onOpenConnection?: (connection: { gatekeeperId: number; item?: string }) => void
  /** Shows the gadget a sent message says its sender was looking at, at the spot in it. Left out, a message's focus only says so. */
  onOpenFocus?: ChatItemHandlers['onOpenFocus']
  outputHref?: ChatItemHandlers['outputHref']
  onSetUpConnection?: ChatItemHandlers['onSetUpConnection']
  onAlwaysApprove?: ChatItemHandlers['onAlwaysApprove']
  /**
   * Approves an action that creates something (`ActionItem.creation`), asking where. Left out,
   * it is approved as any other, which the workspace refuses. Rejects with why it was not made.
   */
  onApproveCreation?: (action: CreationAction) => Promise<void>
  /**
   * The chat was deleted, here or by anyone else in the workspace: go somewhere else, in place of
   * it in the history, so that going back does not come back to it.
   */
  onDeleted: () => void
}

// A gadget's output, where the chat shows one.
const outputOf = (items: readonly ChatItem[], gadgetId: number) =>
  items.find((item): item is OutputItem => item.kind === 'output' && item.workpieceId === gadgetId)

// A gadget by the title the chat shows its output under, where it shows one.
const outputTitle = (items: readonly ChatItem[], gadgetId: number) => outputOf(items, gadgetId)?.title

// Pinned turn cards that ask the user to decide (Approve, Deny, Set up) float above the composer.
const needsInteraction = (item: ChatItem): boolean =>
  (item.kind === 'action' && item.state === 'pending' && !item.kept && !item.goesAhead && (!item.waitsForKeep || Boolean(item.failure))) ||
  (item.kind === 'connection' && item.state === 'pending') ||
  (item.kind === 'webFetch' && item.state === 'pending')

/** One chat, live: its title, the messages as they arrive, and the composer. */
const NO_BINDINGS: { gadgetId: number; name: string }[] = []
const NO_IDS: number[] = []
// What is asked about is opened to as a row is, kept as the conversation's own rows are: each
// ask afresh, folded, once the changes asked about before are kept.
const keepKey = ({ epoch }: KeepAsk) => `keep:${epoch ?? ''}`

// How long the agent may go on thinking after a reply before the mascot shows again under it.
const REAPPEAR_MS = 900

// Every gadget a chat's waiting changes are about, and what they reach.
const keptGadgetIds = ({ created, edited, bindings, updates }: ProposedChanges) => [
  ...created.map(({ gadgetId }) => gadgetId), ...edited, ...bindings.flatMap(({ gadgetId, target }) => [gadgetId, target]), ...updates.map(({ gadgetId }) => gadgetId),
]

// The gadgets the changes are to, each once: those made, then changed, updated, and given something.
const keptApps = ({ created, edited, updates, bindings }: ProposedChanges): number[] =>
  [...new Set([...created.map(({ gadgetId }) => gadgetId), ...edited, ...updates.map(({ gadgetId }) => gadgetId), ...bindings.map(({ gadgetId }) => gadgetId)])]

// A gadget the changes are to by the title the conversation shows it under, else the workspace
// has it by, else the changes gave it.
const keptTitle = (output: OutputItem | undefined, known: GadgetTitle | undefined, changes: ProposedChanges, gadgetId: number) =>
  output?.title ?? known?.title ?? changes.created.find((made) => made.gadgetId === gadgetId)?.title

// A gadget the changes are about, as an output to show, as its row in the conversation has it
// where it has one, else a draft where the changes make it.
const keptOutput = (items: readonly ChatItem[], changes: ProposedChanges, gadgetId: number, title: string | undefined): OutputItem =>
  outputOf(items, gadgetId)
    ?? { kind: 'output', id: 0, key: `keep-${gadgetId}`, workpieceId: gadgetId, title: title ?? 'Untitled', type: 'gadget', draft: changes.created.some((made) => made.gadgetId === gadgetId) }

export const ChatPane = ({ workspaceId, chatId, initialTitle, onOpenWorkspace, onOpenAgent, onOpenSettings, headerEnd, onOpenAttachment, onOpenOutput, onOpenConnection, onOpenFocus, outputHref, onSetUpConnection, onAlwaysApprove, onApproveCreation, onDeleted }: ChatPaneProps) => {
  const { chat, actions } = useChatSession(workspaceId, chatId)
  // What the viewer is looking at in the gadget beside the chat, which the next message can say.
  const viewing = useViewing(workspaceId, chatId)
  // What the bindings it waits to keep reach, by the names people know them by.
  const keeping = chat.status === 'ready' ? chat.keep?.changes : undefined
  const keepBindings = useBindingTitles(workspaceId, chatId, keeping?.bindings ?? NO_BINDINGS)
  // The gadgets they change that the conversation does not name, by the titles the workspace has.
  const keepGadgets = useGadgetTitles(workspaceId, keeping ? keptGadgetIds(keeping) : NO_IDS)
  // The apps they are to, named, each opened from them.
  const keepApps = chat.status === 'ready' && keeping
    ? keptApps(keeping).map((gadgetId) => {
      const output = outputOf([...chat.items, ...chat.pinned], gadgetId)
      const known = keepGadgets.get(gadgetId)
      return {
        gadgetId,
        title: keptTitle(output, known, keeping, gadgetId),
        icon: output?.format?.icon ?? known?.icon,
        files: keeping.files[gadgetId],
        worktree: output?.type === 'worktree' || known?.worktree,
        created: keeping.created.some((made) => made.gadgetId === gadgetId),
      }
    })
    : []
  // The actions keeping carries out, as the conversation lists them, each once: their rows ask nothing.
  const queued = chat.status === 'ready' && keeping
    ? keptActions([...chat.items, ...chat.pinned])
    : []
  // Reuse the route frame's `useChatLibrary()` snapshot (connections, `hasGadgetUi`, and
  // `hasActionCard`) when present so opening a chat triggers only one connection scan and one
  // `describe()` pass; fall back to direct hooks only when ChatPane is mounted standalone.
  const sharedLibrary = useSharedChatLibrary(workspaceId, chatId)
  // Warn directly on pending connection requests that would block existing collaborators.
  const pendingConnectionRequests = useMemo(() =>
    chat.status === 'ready'
      ? [...chat.items, ...chat.pinned].flatMap((item) =>
          item.kind === 'connection'
            && item.state === 'pending'
            && item.vendorId !== AI_MODEL_CONNECTION_ID
            && item.vendorId !== AGENT_SPAWNER_CONNECTION_ID
            ? [{ id: item.id, candidate: { vendorId: item.vendorId, urlPattern: item.resourceUrlPattern } }]
            : [])
      : [],
    [chat],
  )
  const connectionWarningFor = usePendingConnectWarnings(workspaceId, pendingConnectionRequests)
  const items = chat.status === 'ready' ? chat.items : undefined
  const pinned = chat.status === 'ready' ? chat.pinned : undefined
  // What an action changes, shown beside the chat where its connection draws it: skip the full
  // chat walk entirely when the route frame's `sharedLibrary` already supplies connections and
  // capabilities, and keep the standalone fallback keyed on stable `items`/`pinned` rather than
  // the per-token `chat` snapshot.
  const acted = useMemo(
    () => (sharedLibrary || !items
      ? []
      : actedThrough({ status: 'ready', items, pinned: pinned ?? [], title: undefined, agentActive: false, mode: 'review' })),
    [sharedLibrary, items, pinned],
  )
  const fallbackConnectionRevision = useMemo(
    () => (sharedLibrary || !items
      ? 0
      : connectionsSeen({ status: 'ready', items, pinned: pinned ?? [], title: undefined, agentActive: false, mode: 'review' })),
    [sharedLibrary, items, pinned],
  )
  const fallbackConnections = useWorkspaceConnections(
    workspaceId,
    !sharedLibrary && (acted.length > 0 || queued.length > 0),
    fallbackConnectionRevision,
  )
  const workspaceConnections = sharedLibrary ? sharedLibrary.connections : fallbackConnections
  const actionServices = useMemo(() => {
    const map = new Map<number, { name: string; logoUrl?: string }>()
    for (const entry of workspaceConnections ?? []) {
      const mark = actionServiceOf(entry)
      if (mark) map.set(entry.id, mark)
    }
    return map
  }, [workspaceConnections])
  const fallbackCaps = useConnectionCapabilities(sharedLibrary ? undefined : workspaceId, acted)
  const previews = sharedLibrary ? sharedLibrary.previews : fallbackCaps.previews
  const actionCards = sharedLibrary ? sharedLibrary.actionCards : fallbackCaps.actionCards
  const settledCapabilities = sharedLibrary ? sharedLibrary.settledCapabilities : fallbackCaps.settled
  const previewOf = useCallback((action: Pick<ActionItem, 'gatekeeperId' | 'location'>) => {
    const { gatekeeperId, location } = action
    if (!onOpenConnection || gatekeeperId === undefined || (!location && !previews.has(gatekeeperId))) return undefined
    return () => onOpenConnection({ gatekeeperId, item: location?.anchor })
  }, [onOpenConnection, previews])

  const model = useDefaultModel()
  const workspaces = useWorkspaces()
  const connection = useConnectionNotice()
  // Why the last message could not be sent, when it never reached the conversation.
  const [problem, setProblem] = useState<string>()
  // What a row asked for that this app cannot do yet.
  const [notice, setNotice] = useState<string>()
  const [disclosure] = useState(() => new DisclosureStore())
  const composer = useRef<ComposerHandle>(null)
  // The viewer's own draft of the next message, kept on this device as it is written.
  const draftKey = chatDraftKey(useApi().user.id, workspaceId, chatId)
  const list = useRef<MessageListHandle>(null)
  const [sentFirst] = useState(() => firstMessageOf(workspaceId, chatId))
  const work = chat.status === 'ready' ? chat.work : EMPTY_FEED.work
  // Split `work` strictly in chronological order around the live streaming reply (`writing`):
  // - `stepsBeforeDraft`: trace steps that came before the reply (or all trace steps while not writing)
  // - `writingEntry`: the live inline reply itself
  // - `stepsAfterDraft`: tool calls started after the reply's text in the same step
  // Live `createGadget` calls are excluded from `WorkLog` because they show on the mascot
  // ("Creating your document") and commit as `OutputCard`s rather than trace steps.
  const writingIndex = work.findIndex((step) => step.type === 'writing' && step.text.trim() !== '')
  const writingEntry = writingIndex === -1 ? undefined : (work[writingIndex] as Extract<WorkEntry, { type: 'writing' }>)
  const stepsBeforeDraft = useMemo(
    () => (writingIndex === -1 ? work : work.slice(0, writingIndex)).filter(
      (step): step is TraceEntry => step.type !== 'writing' && !(step.type === 'call' && step.creation),
    ),
    [work, writingIndex],
  )
  const stepsAfterDraft = useMemo(
    () => (writingIndex === -1 ? [] : work.slice(writingIndex + 1)).filter(
      (step): step is TraceEntry => step.type !== 'writing' && !(step.type === 'call' && step.creation),
    ),
    [work, writingIndex],
  )
  const [thinkingDisplay] = useThinkingDisplay()
  const [liveThinking, setLiveThinking] = useState<{ open: boolean; setting: ThinkingDisplay }>()
  // `expanded` starts open while working; `collapsed` and `hidden` start with only the stationary
  // 32px mascot + status up top (clicking the mascot/status opens the trace right beneath it).
  const liveWorkOpen = liveThinking?.setting === thinkingDisplay ? liveThinking.open : thinkingDisplay === 'expanded'
  const stepsOpen = thinkingDisplay === 'expanded'
  const liveStepKeys = useMemo(() => [...stepsBeforeDraft, ...stepsAfterDraft].map(({ key }) => key), [stepsBeforeDraft, stepsAfterDraft])
  const toggledWork = useOpenKeys(disclosure, liveStepKeys)
  // Switching the Thinking display setting applies uniformly across every reply and step in this
  // chat: clear per-reply trace toggles and per-step overrides so a previously expanded trace is
  // not inverted shut when switching from Collapsed to Expanded (or vice versa).
  const prevThinkingDisplay = useRef(thinkingDisplay)
  const traceKeysRef = useRef<() => string[]>(() => [])
  traceKeysRef.current = () => {
    const keys = [...liveStepKeys]
    for (const item of items ?? []) {
      if (item.kind !== 'assistant') continue
      keys.push(`${item.key}:thinking`)
      for (const step of item.trace) keys.push(step.key)
    }
    return keys
  }
  useLayoutEffect(() => {
    if (prevThinkingDisplay.current === thinkingDisplay) return
    prevThinkingDisplay.current = thinkingDisplay
    disclosure.clear(traceKeysRef.current())
    setLiveThinking(undefined)
  }, [thinkingDisplay, disclosure])
  const working = chat.status === 'ready' && chat.activity !== undefined
  const livePanelId = useId()
  // Clicking the mascot, status text, or trace toggle opens or closes the trace steps directly
  // beneath the header for this chat until the Thinking setting changes.
  const toggleLiveThinking = useHandler(() => {
    setLiveThinking({ open: !liveWorkOpen, setting: thinkingDisplay })
  })
  const keepKeys = useMemo(() => (chat.status === 'ready' && chat.keep ? [keepKey(chat.keep)] : []), [chat])
  const keepOpen = useOpenKeys(disclosure, keepKeys)
  const title = (chat.status === 'ready' ? chat.title : undefined) ?? initialTitle
  const cardEpoch = chat.status === 'ready' ? chat.actionCardEpoch : undefined
  const reducedMotion = useReducedMotion()
  const hasDraft = working && writingEntry !== undefined
  const writingReply = hasDraft && chat.activity === WRITING
  // Once a reply has landed, the agent is usually only ending its turn. The mascot comes back under
  // the reply only when that lasts or work starts, so it does not flash where the reply just took over.
  const lastItem = items?.at(-1)
  const lastReplyId = lastItem?.kind === 'assistant' ? lastItem.id : undefined
  const loaded = items !== undefined
  const [afterReply, setAfterReply] = useState({ id: lastReplyId, loaded, quiet: false })
  // Decided in the render the reply arrives in, not the one after: the mascot's exit below holds back
  // what arrived since it last looked, and a render late it would count the reply as already there.
  // Only a reply that arrives while the chat is open: one found as it loads has not just landed.
  const replyLanded = afterReply.id !== lastReplyId && afterReply.loaded
  if (afterReply.id !== lastReplyId || afterReply.loaded !== loaded) {
    setAfterReply({ id: lastReplyId, loaded, quiet: replyLanded && working && lastReplyId !== undefined })
  }
  useEffect(() => {
    if (!afterReply.quiet) return
    const timer = setTimeout(() => setAfterReply((now) => (now.id === afterReply.id ? { ...now, quiet: false } : now)), REAPPEAR_MS)
    return () => clearTimeout(timer)
  }, [afterReply.id, afterReply.quiet])
  const quiet = replyLanded ? lastReplyId !== undefined : afterReply.quiet
  const endingTurn = quiet && working && chat.activity === THINKING && work.length === 0
  const presenceWorking = working && !writingReply && !endingTurn
  const beforeWorking = presenceWorking && !hasDraft
  const afterWorking = presenceWorking && hasDraft
  // Always let the mascot finish animating out BEFORE rendering the assistant's message (either
  // the streaming draft or a fast-committing final reply) or switching to the trace toggle.
  const [mascotExit, setMascotExit] = useState<{
    wasVisible: boolean
    wasSlot: 'before' | 'after' | undefined
    hiding: boolean
    slot: 'before' | 'after' | undefined
    holdAfterId: number
    lastItems: ChatItem[] | undefined
    round: number
  }>({
    wasVisible: presenceWorking,
    wasSlot: beforeWorking ? 'before' : afterWorking ? 'after' : undefined,
    hiding: false,
    slot: undefined,
    holdAfterId: Infinity,
    lastItems: items,
    round: 0,
  })
  const activeMascotSlot: 'before' | 'after' | undefined = beforeWorking ? 'before' : afterWorking ? 'after' : undefined
  if (presenceWorking !== mascotExit.wasVisible || activeMascotSlot !== mascotExit.wasSlot) {
    const startHiding = mascotExit.wasVisible && !presenceWorking && !reducedMotion
    setMascotExit({
      wasVisible: presenceWorking,
      wasSlot: activeMascotSlot,
      hiding: startHiding,
      slot: startHiding ? mascotExit.wasSlot : undefined,
      holdAfterId: startHiding ? (mascotExit.lastItems?.at(-1)?.id ?? -1) : Infinity,
      lastItems: items,
      round: mascotExit.round + 1,
    })
  } else if (mascotExit.lastItems !== items) {
    setMascotExit((now) => (now.lastItems === items ? now : { ...now, lastItems: items }))
  }
  useEffect(() => {
    if (!mascotExit.hiding) return
    const timer = setTimeout(
      () => setMascotExit((now) => (now.round === mascotExit.round ? { ...now, hiding: false, slot: undefined, holdAfterId: Infinity } : now)),
      MASCOT_LEAVE_MS,
    )
    return () => clearTimeout(timer)
  }, [mascotExit.hiding, mascotExit.round])
  const visibleItems = useMemo(() => {
    if (!items || !mascotExit.hiding) return items
    const held = items.some((item) => item.kind === 'assistant' && item.id > mascotExit.holdAfterId)
    return held ? items.filter((item) => item.kind !== 'assistant' || item.id <= mascotExit.holdAfterId) : items
  }, [items, mascotExit.hiding, mascotExit.holdAfterId])
  const holdingCommitted = mascotExit.hiding && visibleItems !== items
  // Track handover from `LiveTurn` into committed `messages` (and promotion of steps from
  // `stepsAfterDraft` into `stepsBeforeDraft` when a text+toolCall step commits) so nothing jumps
  // or flickers across commits.
  const showingDraft = hasDraft && !mascotExit.hiding
  const showingAfter = working && liveWorkOpen && stepsAfterDraft.length > 0
  const [handover, setHandover] = useState<{
    items: ChatItem[] | undefined
    working: boolean
    liveWorkOpen: boolean
    showingBefore: boolean
    stepsOpen: boolean
    showingDraft: boolean
    afterKeys: readonly string[]
    lastBefore: TraceEntry[]
    setting: ThinkingDisplay
    traced: ReadonlyMap<string, boolean>
    expanded: ReadonlySet<string>
    streamed: ReadonlySet<string>
    promoted: boolean
  }>({
    items: visibleItems,
    working,
    liveWorkOpen,
    showingBefore: working && liveWorkOpen && stepsBeforeDraft.length > 0,
    stepsOpen,
    showingDraft,
    afterKeys: [],
    lastBefore: [],
    setting: thinkingDisplay,
    traced: new Map(),
    expanded: new Set(),
    streamed: new Set(),
    promoted: false,
  })
  const showingBefore =
    (working && liveWorkOpen && stepsBeforeDraft.length > 0) ||
    (holdingCommitted && liveWorkOpen && handover.lastBefore.length > 0)
  const afterKeySig = stepsAfterDraft.map(({ key }) => key).join('\0')
  const prevAfterKeySig = handover.afterKeys.join('\0')
  if (
    handover.items !== visibleItems ||
    handover.working !== working ||
    handover.liveWorkOpen !== liveWorkOpen ||
    handover.showingBefore !== showingBefore ||
    handover.stepsOpen !== stepsOpen ||
    handover.showingDraft !== showingDraft ||
    prevAfterKeySig !== afterKeySig ||
    handover.setting !== thinkingDisplay ||
    (stepsBeforeDraft.length > 0 && handover.lastBefore !== stepsBeforeDraft)
  ) {
    const baseTraced = handover.setting !== thinkingDisplay ? new Map<string, boolean>() : handover.traced
    const baseExpanded = handover.setting !== thinkingDisplay ? new Set<string>() : handover.expanded
    const after = handover.items?.at(-1)?.id ?? Infinity
    const arrived = (visibleItems ?? []).filter((item): item is AssistantItem => item.kind === 'assistant' && item.id > after)
    const arrivedWithTrace = arrived.filter((item) => item.trace.length > 0)
    const nextTraced = arrivedWithTrace.length > 0 && (handover.showingBefore || handover.liveWorkOpen !== (thinkingDisplay === 'expanded'))
      ? new Map([...baseTraced, ...arrivedWithTrace.map(({ key }) => [key, handover.showingBefore] as const)])
      : baseTraced
    const expandedArrived = handover.showingBefore && handover.stepsOpen ? arrivedWithTrace.map(({ key }) => key) : []
    const streamedArrived = handover.showingDraft ? arrived.map(({ key }) => key) : []
    const promoted = handover.afterKeys.length > 0 && stepsAfterDraft.length === 0 &&
      stepsBeforeDraft.length > 0 && handover.afterKeys.includes(stepsBeforeDraft[0]!.key)
    const startedNewTurn = !handover.working && working && stepsBeforeDraft.length === 0
    const nextLastBefore = stepsBeforeDraft.length > 0
      ? stepsBeforeDraft
      : startedNewTurn || arrivedWithTrace.length > 0
        ? []
        : handover.lastBefore
    setHandover({
      items: visibleItems,
      working,
      liveWorkOpen,
      showingBefore,
      stepsOpen,
      showingDraft,
      afterKeys: stepsAfterDraft.map(({ key }) => key),
      lastBefore: nextLastBefore,
      setting: thinkingDisplay,
      traced: nextTraced,
      expanded: expandedArrived.length > 0 ? new Set([...baseExpanded, ...expandedArrived]) : baseExpanded,
      streamed: streamedArrived.length > 0 ? new Set([...handover.streamed, ...streamedArrived]) : handover.streamed,
      promoted,
    })
  }
  const latest = visibleItems?.at(-1)
  const handingOver = !!latest && handover.traced.get(latest.key) === true && stepsBeforeDraft.length === 0
  const closingBefore = stepsBeforeDraft.length > 0 ? stepsBeforeDraft : handingOver ? [] : handover.lastBefore
  // Show the trace expand/collapse toggle in place of the mascot header once the mascot has
  // finished animating out, unless thinking is completely hidden and the user did not open it.
  const beforeTraceToggle = showingDraft && !mascotExit.hiding && closingBefore.length > 0 && (thinkingDisplay !== 'hidden' || liveWorkOpen)
  const workspace = workspaces.status === 'ready' ? workspaces.workspaces.find(({ id }) => id === workspaceId) : undefined
  // Its files go up as they are added, unless the workspace has no room for one, and the message
  // then carries them as they are there.
  const uploads = useDraftUploads(workspaceId, undefined, workspace?.storageBytes)
  const look = useWorkspaceLooks()[workspaceId]
  const restricted = workspace?.containsRestrictedData === true
  // Hold off mounting `cardHtml` or sidebar previews until `LiveWorkspace` has delivered this
  // workspace's live metadata (including `containsRestrictedData`), so a restricted workspace
  // never flashes an unredacted preview before its restriction policy arrives.
  const restrictionKnown = workspace !== undefined && workspaces.status === 'ready' && workspaces.liveIds?.has(workspaceId) === true
  const suppressPreview = !restrictionKnown
  // On-demand gatekeeper card HTML fetched through `ChatSession.renderActionCard()` ONLY for
  // expanded pending actions on connections advertising `hasActionCard: true`, never stored in SQL.
  const [cardResults, setCardResults] = useState<
    ReadonlyMap<number, { status: 'ready'; html: string } | { status: 'none' } | { status: 'failed'; message: string }>
  >(() => new Map())
  const fetchingCardsRef = useRef(new Set<number>())
  const cardSessionRef = useRef(0)
  useEffect(() => {
    cardSessionRef.current++
    fetchingCardsRef.current.clear()
    setCardResults((prev) => (prev.size === 0 ? prev : new Map()))
    return () => {
      cardSessionRef.current++
      fetchingCardsRef.current.clear()
    }
  }, [workspaceId, chatId, actions, cardEpoch])
  // Keyed on `items` and `pinned` (which `ChatSession` keeps reference-stable while streaming
  // words) rather than the full `chat` snapshot so mounted `ChatItemView` rows never rerender
  // per streamed token.
  const pendingConnectionActions = useMemo(() => {
    if (!items && !pinned) return [] as ActionItem[]
    const rows = [...(items ?? []), ...(pinned ?? [])]
    return rows.filter((row): row is ActionItem =>
      row.kind === 'action'
      && row.state === 'pending'
      && !row.creation
      && !row.kept
      && !row.goesAhead
      && row.gatekeeperId !== undefined,
    )
  }, [items, pinned])
  const cardEligibleActions = useMemo(
    () => pendingConnectionActions.filter((row) => actionCards.has(row.gatekeeperId!)),
    [pendingConnectionActions, actionCards],
  )
  const cardToggleKeys = useMemo(
    () => cardEligibleActions.flatMap(({ actionId }) => {
      const keys = cardShownKeys(actionId)
      return [keys.shown, keys.hidden]
    }),
    [cardEligibleActions],
  )
  const cardToggled = useOpenKeys(disclosure, cardToggleKeys)
  // First pending capable action per turn whose card has not resolved to `none` starts expanded;
  // wait while an earlier connection's `describe()` is still in flight so a faster later
  // connection never flashes open and then collapses once the earlier one answers.
  const hasOlderHistory = chat.status === 'ready' && chat.hasEarlier
  const defaultExpandedCardIds = useMemo(() => {
    const expanded = new Set<number>()
    const blockedTurns = new Set<string>()
    for (const action of pendingConnectionActions) {
      if (action.turnId === 'start' && hasOlderHistory) continue
      if (blockedTurns.has(action.turnId)) continue
      const gkId = action.gatekeeperId!
      if (!settledCapabilities.has(gkId)) {
        blockedTurns.add(action.turnId)
        continue
      }
      if (!actionCards.has(gkId)) continue
      if (cardResults.get(action.actionId)?.status === 'none') continue
      blockedTurns.add(action.turnId)
      expanded.add(action.actionId)
    }
    return expanded
  }, [pendingConnectionActions, settledCapabilities, actionCards, cardResults, hasOlderHistory])
  const retryActionCard = useCallback((actionId: number) => {
    setCardResults((prev) => {
      if (prev.get(actionId)?.status !== 'failed') return prev
      const next = new Map(prev)
      next.delete(actionId)
      return next
    })
  }, [])
  const actionCardOf = useCallback((item: ActionItem) => {
    if (item.state !== 'pending' || item.creation || item.kept || item.goesAhead) return undefined
    if (item.gatekeeperId === undefined || !actionCards.has(item.gatekeeperId)) return undefined
    const result = cardResults.get(item.actionId)
    if (result?.status === 'none') return undefined
    return {
      available: true,
      html: result?.status === 'ready' ? result.html : undefined,
      error: result?.status === 'failed' ? result.message : undefined,
      onRetry: result?.status === 'failed' ? () => retryActionCard(item.actionId) : undefined,
      defaultOpen: defaultExpandedCardIds.has(item.actionId),
    }
  }, [actionCards, cardResults, defaultExpandedCardIds, retryActionCard])
  const wantedCardIds = useMemo(() => {
    if (restricted || suppressPreview) return [] as number[]
    const ids: number[] = []
    for (const action of cardEligibleActions) {
      if (cardResults.has(action.actionId)) continue
      const isOpen = isCardExpanded(cardToggled, cardShownKeys(action.actionId), defaultExpandedCardIds.has(action.actionId))
      if (isOpen) ids.push(action.actionId)
    }
    return ids
  }, [restricted, suppressPreview, cardEligibleActions, cardResults, cardToggled, defaultExpandedCardIds])
  useEffect(() => {
    if (wantedCardIds.length === 0) return
    const sessionToken = cardSessionRef.current
    for (const id of wantedCardIds) {
      if (fetchingCardsRef.current.has(id)) continue
      fetchingCardsRef.current.add(id)
      void actions.renderActionCard(id).then(
        (html) => {
          fetchingCardsRef.current.delete(id)
          if (cardSessionRef.current !== sessionToken) return
          setCardResults((prev) => {
            const next = new Map(prev)
            next.set(id, html ? { status: 'ready', html } : { status: 'none' })
            return next
          })
        },
        (error: unknown) => {
          fetchingCardsRef.current.delete(id)
          if (cardSessionRef.current !== sessionToken) return
          const message = error instanceof Error && error.message ? error.message : 'Couldn’t load preview.'
          setCardResults((prev) => {
            const next = new Map(prev)
            next.set(id, { status: 'failed', message })
            return next
          })
        },
      )
    }
  }, [wantedCardIds, actions, cardEpoch])
  // In Auto, what it still asks about is what its organization requires approval for.
  const automatic = chat.status === 'ready' && chat.mode === 'auto'
  // Review until the chat's own is read, as a new chat is.
  const inReview = chat.status === 'ready' && (chat.mode ?? 'review') === 'review'
  // The way on once the credits ran out: opened by Continue, and by itself once for each time
  // they ran out, by the row that says so, as the old app did. Put away, it stays away for that row.
  const ranOut = items && outOfCreditsAt(items)
  const [creditsShown, setCreditsShown] = useState<{ open: boolean; seen?: string }>({ open: false })
  const outOfCredits = creditsShown.open || (ranOut !== undefined && ranOut !== creditsShown.seen)
  // The service a connection is being added of, from the + menu; and the connections made for the draft,
  // by their pill's key.
  const [adding, setAdding] = useState<AddableService>()
  const changeAdding = useHandler((open: boolean) => {
    if (!open) setAdding(undefined)
  })
  const added = useRef(new Map<string, AddedConnection>())
  // One made from the menu: the chat has it once the message goes with it. Stable, as it uses
  // only refs, so that the dialog is not drawn again for each word of a reply.
  const [onAdded] = useState(() => async (made: AddedConnection) => {
    const key = `gatekeeper:${made.gatekeeperId}`
    added.current.set(key, made)
    composer.current?.addConnection({ key, title: made.description.title, kind: made.kind, service: made.service, snippet: made.description.snippet })
  })
  // Making a connection in the workspace is building in it, which those who only use it cannot.
  const builds = workspace !== undefined && workspace.role !== 'use'
  const links = useLinkConnections(builds ? workspaceId : undefined, composer, added)
  // The format or the template the next message asks for something as, chosen from the + menu,
  // whose formats and templates are read once the composer is pointed at or written in.
  const [startsWith, setStartsWith] = useState<StartFormat>()
  const [offersWanted, setOffersWanted] = useState(false)
  const wantOffers = useHandler(() => setOffersWanted(true))
  const offers = useComposerOffers({ wanted: offersWanted, builds, workspaceId, onConnect: setAdding, onStartWith: setStartsWith, onDraft: (text) => composer.current?.appendToDraft(text) })
  const addActions = useMemo(() => ({ offers }), [offers])
  const startsWithFormat = useMemo(() => ({ value: startsWith, onChange: setStartsWith }), [startsWith])
  const draftLinks = links?.draft
  const linkForm = links?.form
  // Left once, whether the workspace says it was deleted first or the call returns first.
  const left = useRef(false)
  const leave = () => {
    if (left.current) return
    left.current = true
    onDeleted()
  }
  const gone = chat.status === 'deleted'
  // The workspace's word, which is also how a chat deleted by someone else is left.
  useEffect(() => {
    if (gone) leave()
  })
  // Why the last message did not go, whether it was stopped here or by the server.
  const sendProblem = problem ?? (chat.status === 'ready' ? chat.sendError : undefined)
  useDocumentTitle(title ?? 'Chat')

  // Shown, the workspace keeps the model's cache of the chat warm and tells the viewer of what is
  // new in it (`ChatSession.view`), for as long as it is on screen. Before marking it read below,
  // as coming to it starts over what was marked.
  useEffect(() => {
    if (builds) return actions.view()
  }, [actions, builds])
  // What is on screen has been read: each message that arrives while the tab is in view, and
  // what came while it was away once it is back.
  const latestRow = items?.at(-1)?.id
  useEffect(() => {
    if (!builds) return
    const markIfShown = () => document.visibilityState === 'visible' && actions.markRead()
    markIfShown()
    document.addEventListener('visibilitychange', markIfShown)
    return () => document.removeEventListener('visibilitychange', markIfShown)
  }, [actions, builds, latestRow])
  const commands = useChatCommands(workspaceId, actions.listCommands, chat.status === 'ready')
  // What it makes, and what a change it queues does, beside it as each comes.
  useOpenNewOutputs(chat.status === 'ready' ? chat : undefined, onOpenOutput, previewOf)

  // What a view in an answer suggested, once the viewer clicked Send under it: a message of their
  // own, as from the composer, leaving the draft as it is.
  const sendSuggestion = useHandler(async (message: string) => {
    if (chat.status !== 'ready') return false
    if (model.status !== 'ready') {
      setProblem(describeModelProblem(model))
      return false
    }
    setProblem(undefined)
    list.current?.scrollToLatest()
    const sent = await actions.send(message, model.id)
    if (!sent) list.current?.forgetLatest()
    return sent
  })

  // What the workspace says of a skill or command a message was sent with, while it still offers
  // it: what it is for, and where it is kept. Of anything else a message mentions, no more than
  // the message says itself.
  const describeMention = useHandler((part: MessagePart) => {
    const known = part.type === 'command' ? commands.commands.find(({ name }) => name === part.name) : undefined
    return known && { description: known.description, facts: [known.kind === 'skill' ? 'Skill' : 'Command', ...(known.source ? [known.source] : [])] }
  })

  // What a sent message says its sender was looking at is shown where it still can be; what
  // cannot, such as a connection, which only the old app shows, or a gadget since deleted, says so.
  const library = useLibrary()
  const openFocus = useHandler((focus: ItemFocus) => {
    const rows = chat.status === 'ready' ? [...chat.items, ...chat.pinned] : []
    if (canShowFocus(focus, workspaceId, library.status === 'ready' ? library.outputs : undefined, rows)) return onOpenFocus?.(focus)
    setNotice(`${focus.title} can’t be shown here.`)
  })
  // What each was made as, to draw it with: read only as the rows or the library change, not as
  // a reply streams in, and the same object for as long as it says the same, so that the rows are
  // drawn again only as one becomes known, as when the library is read.
  const focusRows = chat.status === 'ready' ? chat.items : undefined
  const focusPinned = chat.status === 'ready' ? chat.pinned : undefined
  const focusOutputs = library.status === 'ready' ? library.outputs : undefined
  const iconsNow = useMemo(() => focusIconsOf([...(focusRows ?? []), ...(focusPinned ?? [])], workspaceId, focusOutputs), [focusRows, focusPinned, workspaceId, focusOutputs])
  const [focusIcons, setFocusIcons] = useState(iconsNow)
  if (JSON.stringify(focusIcons) !== JSON.stringify(iconsNow)) setFocusIcons(iconsNow)

  // Whoever answers a question goes on in the draft: what they answered with goes away, and the
  // focus would go with it. Not on a touch screen, where a cursor there brings up the keyboard.
  const answered = useHandler(() => {
    if (!window.matchMedia('(pointer: coarse)').matches) composer.current?.focus()
  })
  const answering = useCallback(<Args extends unknown[], Result>(answer: (...args: Args) => Result) => (...args: Args) => {
    answered()
    return answer(...args)
  }, [answered])

  const handlers = useMemo((): ChatItemHandlers => {
    const unavailable = (what: string) => () => setNotice(`${what} isn’t available in this app yet.`)
    return {
      rawMessage: actions.rawMessage,
      describeMention,
      onMarkUnread: builds ? (item) => {
        setNotice(undefined)
        if (connection?.blocked()) return
        actions.markUnreadFrom(item.id).catch((error: unknown) => setNotice(`Couldn’t mark the chat unread: ${messageOf(error)}`))
      } : undefined,
      onOpenAttachment: onOpenAttachment ?? unavailable('Previewing attachments'),
      loadAttachment: actions.attachmentContent,
      messageFiles: (item) => actions.messageFiles(item.id),
      onOpenOutput: onOpenOutput ?? unavailable('Opening outputs'),
      previewOf,
      actionServices,
      actionCardOf,
      onOpenFocus: onOpenFocus && openFocus,
      focusIcons,
      outputHref,
      // What is in the library, which a draft or a worktree is not.
      outputPin: (output) => (output.draft || output.type !== 'gadget' ? undefined : appPinSource({ workspaceId, workpieceId: output.workpieceId, title: output.title, icon: output.format?.icon })),
      onApprove: answering((action) => {
        const { creation } = action
        if (!creation || !onApproveCreation) return actions.approveAction(action.actionId)
        return onApproveCreation({ actionId: action.actionId, title: action.title, gatekeeperId: creation.gatekeeperId }).catch((error: unknown) => setNotice(messageOf(error)))
      }),
      onDeny: answering(actions.rejectAction),
      // A rule applies to what a chat in Review does alone: elsewhere it would be made and leave the action waiting.
      onAlwaysApprove: inReview ? answering(onAlwaysApprove ?? actions.alwaysApprove) : undefined,
      onHookEnabledChange: actions.setHookEnabled,
      onSetUpConnection: onSetUpConnection ?? unavailable('Setting up connections'),
      onDenyConnection: answering(actions.denyConnection),
      connectionWarning: (request) => connectionWarningFor(request.id),
      onApproveWebFetch: answering(actions.approveWebFetches),
      onDenyWebFetch: answering(actions.denyWebFetch),
      onSendSuggestion: sendSuggestion,
      compactionSummary: actions.compactionSummary,
      blocked: () => connection?.blocked() ?? false,
      onRetry: () => (model.status === 'ready' ? actions.retry(model.id) : setProblem(describeModelProblem(model))),
      onContinue: () => setCreditsShown((shown) => ({ ...shown, open: true })),
    }
  }, [actions, describeMention, builds, connection, model, onOpenAttachment, onOpenOutput, previewOf, actionServices, actionCardOf, onOpenFocus, openFocus, focusIcons, outputHref, workspaceId, onSetUpConnection, onAlwaysApprove, inReview, onApproveCreation, sendSuggestion, answering, connectionWarningFor])

  const messages = useMemo(() => {
    // An artefact is shown at the end of its turn, after rows from later messages, so a row's
    // place in the conversation is the furthest sequence reached so far.
    let sequence = 0
    const lastAssistant = working ? undefined : visibleItems?.findLast((item) => item.kind === 'assistant')?.key
    return visibleItems?.map((item, index) => {
      sequence = Math.max(sequence, item.id)
      return {
        id: item.key,
        sequence,
        content: (
            <ChatItemView
              item={item}
              disclosure={disclosure}
              handlers={handlers}
              restricted={restricted}
              suppressPreview={suppressPreview}
              automatic={automatic}
              // The list wraps every row, so messages in a run are told about each other.
              joinsAbove={continuesRun(visibleItems[index - 1], item)}
              joinsBelow={index + 1 < visibleItems.length && continuesRun(item, visibleItems[index + 1])}
              tracedWhileShown={handover.traced.get(item.key)}
              expandedWhileShown={handover.expanded.has(item.key)}
              streamedAlready={handover.streamed.has(item.key)}
              quietActions={item.kind === 'assistant' && item.key !== lastAssistant}
            />
          ),
        }
      }) ?? []
    }, [visibleItems, working, disclosure, handlers, restricted, suppressPreview, automatic, handover.traced, handover.expanded, handover.streamed])

  // Resolves to whether the message went; until it has, the draft stays.
  const sendMessage = useHandler(async (text: string, files: File[], command?: ComposerCommand, connections?: ComposerConnection[], focus?: DraftFocus) => {
    // Whoever says something is taken to where it will appear, and to what answers it, wherever
    // in the conversation they were reading. Only what others say waits for a reader who is not
    // at the end.
    list.current?.scrollToLatest()
    if (chat.status !== 'ready') {
      if (!connection?.blocked()) setProblem('The conversation is still loading. Try again in a moment.')
      return false
    }
    if (model.status !== 'ready') {
      setProblem(describeModelProblem(model))
      return false
    }
    setProblem(undefined)
    setNotice(undefined)
    // A skill is sent as itself, so a format does not go with it.
    const asked = command ? undefined : startsWith
    const named = asked && startWithFormat(asked, text)
    const words = named?.text ?? text
    const formats = named?.formats
    // A skill or command goes as the workspace offers it, given the words; one it no longer
    // offers, such as a skill deleted since, does not go.
    const request = command && slashRequestFor(commands.choices, command, words)
    if (command && !request) {
      setProblem(missingCommand(command))
      return false
    }
    // The connections after the words, each where its capsule shows it.
    const given = connections?.flatMap(({ key }) => added.current.get(key) ?? []) ?? []
    const { text: written, capsules } = withCapsules(words, given)
    // What the viewer was looking at goes with the words, where its pill was left on; a skill goes without.
    const spendOffers = offersUpToNow()
    list.current?.scrollToLatest()
    const sent = await actions.send(request ?? written, model.id, uploads?.attachable(files) ?? files, capsules.length ? capsules : undefined, formats, focus && !request ? messageFocusOf(focus) : undefined)
    if (!sent) list.current?.forgetLatest()
    if (sent && !request) spendOffers()
    // Unless another format has been chosen to start with meanwhile.
    if (sent) setStartsWith((current) => (current === asked ? undefined : current))
    return sent
  })

  // The header and the composer are drawn again only for what they show. The chat renders for
  // every piece of a reply that streams in, and they are most of what it would draw again then.
  const ready = chat.status === 'ready'
  const openSettings = useHandler(() => onOpenSettings?.())
  const openWorkspace = useHandler(onOpenWorkspace)
  // The agent whose run it is, by what the header shows of it, so that each update does not draw it again.
  const agentKey = ready ? chat.agent?.key : undefined
  const agentName = ready ? chat.agent?.name : undefined
  const openAgent = useHandler(() => agentKey !== undefined && onOpenAgent?.(agentKey))
  const hasAgentPage = onOpenAgent !== undefined
  const hasSettings = onOpenSettings !== undefined
  const workspaceTitle = workspace?.title
  const header = useMemo(() => (workspaceTitle !== undefined || title) && (
    <ChatHeader
      workspace={workspaceTitle !== undefined ? { id: workspaceId, title: workspaceTitle, label: workspaceLabel(workspaceTitle), look, onOpen: openWorkspace } : undefined}
      agent={agentKey !== undefined && agentName !== undefined ? { agentKey, name: agentName, onOpen: hasAgentPage ? openAgent : undefined } : undefined}
      title={title}
      onOpenSettings={hasSettings ? () => openSettings() : undefined}
    />
  ), [workspaceTitle, agentKey, agentName, openAgent, hasAgentPage, title, workspaceId, look, openWorkspace, hasSettings, openSettings])

  const stopAgent = useHandler(() => {
    if (connection?.blocked()) return false
    setProblem(undefined)
    actions.dismissSendError()
    return actions.stopAgent().catch((error: unknown) => {
      setProblem(`The agent couldn’t be stopped: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    })
  })
  const dismissProblem = useHandler(() => {
    setProblem(undefined)
    actions.dismissSendError()
  })
  const usage = ready ? chat.usage : undefined
  const modelId = model.status === 'ready' ? model.id : undefined
  const agentActive = ready && chat.agentActive
  const waiting = ready ? chat.waiting : undefined
  const composerCommands = commands.commands
  const draftUploads = uploads?.composer
  const commandsLoading = commands.loading
  const { summary: logged, take: takeLogs, peek: peekLogs, discard: discardLogs } = useCapturedLogs(workspaceId, chatId)
  const addLogs = useHandler(() => {
    const text = takeLogs()
    if (text) composer.current?.appendToDraft(text)
  })
  // Review until the chat's own is read, as a new chat is.
  const chatMode = (ready ? chat.mode : undefined) ?? 'review'
  const composerMode = useMemo(() => ({ mode: chatMode, restricted, onChange: (next: ChatMode) => void actions.setMode(next) }), [chatMode, restricted, actions])
  const composerElement = useMemo(() => (
    <div className="flex flex-col gap-2">
    <CapturedLogsChip
      count={logged.count}
      severity={logged.severity}
      preview={logged.count ? peekLogs() : undefined}
      onAdd={addLogs}
      onDiscard={discardLogs}
    />
    <Composer
      ref={composer}
      onSend={sendMessage}
      draftKey={draftKey}
      uploads={draftUploads}
      commands={composerCommands}
      commandsLoading={commandsLoading}
      onCommandsWanted={wantOffers}
      links={draftLinks}
      addActions={addActions}
      format={startsWithFormat}
      viewing={viewing}
      stop={agentActive && waiting ? { waiting, onStop: stopAgent } : undefined}
      problem={sendProblem === undefined ? undefined : { message: sendProblem, onDismiss: dismissProblem }}
      endSlot={<ComposerMenu mode={composerMode} modelId={modelId} onProblem={setProblem} />}
    />
    <ChatStatusLine usage={usage} modelId={modelId} />
    </div>
  ), [usage, modelId, composerMode, logged, peekLogs, discardLogs, addLogs, sendMessage, draftKey, draftUploads, composerCommands, commandsLoading, wantOffers, draftLinks, addActions, startsWithFormat, viewing, agentActive, waiting, stopAgent, sendProblem, dismissProblem])

  const hasEarlier = ready && chat.hasEarlier
  const loadingEarlier = ready && chat.loadingEarlier
  const historyError = ready ? chat.historyError : undefined
  const history = useMemo(
    () => ({ hasMore: hasEarlier, loading: loadingEarlier, error: historyError, onLoadEarlier: actions.loadEarlier }),
    [hasEarlier, loadingEarlier, historyError, actions.loadEarlier],
  )

  const [approvingAll, setApprovingAll] = useState(false)
  const feedPinned = chat.status === 'ready' ? chat.pinned.filter((item) => !needsInteraction(item)) : []
  const dockPinned = chat.status === 'ready' ? chat.pinned.filter(needsInteraction) : []
  const keepStuck = queued.some(({ failure }) => failure?.retryable === false)
  const approvableActionIds = dockPinned
    .filter((item): item is ActionItem => item.kind === 'action' && !item.creation && item.failure?.retryable !== false)
    .map(({ actionId }) => actionId)
  const approvableFetchIds = dockPinned
    .filter((item): item is Extract<ChatItem, { kind: 'webFetch' }> => item.kind === 'webFetch')
    .map(({ requestId }) => requestId)
  const canKeepInBulk = chat.status === 'ready' && Boolean(chat.keep) && !chat.keep!.sending && !keepStuck
  const approvableCount = approvableActionIds.length + approvableFetchIds.length + (canKeepInBulk ? 1 : 0)
  const handleApproveAll = useHandler(async () => {
    if (approvingAll || connection?.blocked()) return
    setApprovingAll(true)
    try {
      if (approvableFetchIds.length > 0) await actions.approveWebFetches(approvableFetchIds)
      for (const actionId of approvableActionIds) await actions.approveAction(actionId)
      if (canKeepInBulk) await actions.keepChanges()
      if (!window.matchMedia('(pointer: coarse)').matches) composer.current?.focus()
    } finally {
      setApprovingAll(false)
    }
  })

  // What swiping a waiting card to either side answers: what its own buttons do, its yes to the
  // right and its no to the left. None in a workspace that has read sensitive data, where each
  // request is read in full, under its warning, before it is answered.
  const swipeAnswers = (item: (typeof dockPinned)[number]): Pick<InteractionDockItem, 'approve' | 'deny'> => {
    if (restricted) return {}
    switch (item.kind) {
      case 'action':
        return {
          // One that failed for good cannot be tried again, only denied.
          approve: item.failure?.retryable === false ? undefined : { label: 'Approve', onAct: () => handlers.onApprove(item) },
          deny: { label: 'Deny', onAct: () => handlers.onDeny(item.actionId) },
        }
      case 'connection':
        return {
          approve: { label: 'Set up', onAct: () => handlers.onSetUpConnection(item) },
          deny: { label: 'Deny', onAct: () => handlers.onDenyConnection(item.requestId) },
        }
      case 'webFetch':
        return {
          approve: { label: 'Approve', onAct: () => handlers.onApproveWebFetch([item.requestId]) },
          deny: { label: 'Deny', onAct: () => handlers.onDenyWebFetch(item.requestId) },
        }
      default:
        return {}
    }
  }

  const dockItems: InteractionDockItem[] = []
  if (chat.status === 'ready') {
    for (const item of dockPinned) {
      dockItems.push({
        key: item.key,
        ...swipeAnswers(item),
        content: (
          <ChatItemView
            item={item}
            disclosure={disclosure}
            handlers={handlers}
            restricted={restricted}
            suppressPreview={suppressPreview}
            automatic={automatic}
          />
        ),
      })
    }
    if (chat.keep) {
      const keepChanges = keepChangeLines(
        { ...chat.keep, actions: Math.max(0, chat.keep.actions - queued.length) },
        (gadgetId) => outputTitle([...chat.items, ...chat.pinned], gadgetId) ?? keepGadgets.get(gadgetId)?.title,
        (gadgetId, name) => keepBindings.get(bindingKey(gadgetId, name)),
        false,
      )
      dockItems.push({
        key: `keep:${keepKey(chat.keep)}`,
        // Kept by a swipe as by its button. Discarding is left to the button: it throws the
        // chat's changes away, which is not for a slip of the hand.
        approve: canKeepInBulk && !restricted ? { label: 'Keep', onAct: answering(actions.keepChanges) } : undefined,
        content: (
          <KeepChangesCard
            changes={keepChanges}
            reason={keepReason(chat.keep)}
            automatic={automatic}
            restricted={restricted}
            onKeepAlways={chat.mode === 'review' && !restricted ? answering(actions.keepAlways) : undefined}
            // One file of a folder is said by its own name, which its folder's link would not open.
            // One that failed is answered on its own card, which says what to check first.
            requests={queued.map((action) => ({ id: action.failure ? undefined : action.actionId, title: action.title, resource: action.location ? { title: action.location.label } : action.resource, item: action.location?.anchor, required: action.needsApproval, incomplete: action.incomplete, service: action.gatekeeperId === undefined ? undefined : actionServices.get(action.gatekeeperId), onOpen: previewOf(action) }))}
            onDenyRequests={answering(() => actions.denyActions(askedActions(queued, automatic).map(({ actionId }) => actionId)))}
            onDenyRequest={answering((ids: number[]) => actions.rejectActions(ids))}
            onKeep={answering(actions.keepChanges)}
            sending={chat.keep.sending}
            // One that failed for good is denied on its own card first: keeping would stop at it again.
            stuck={keepStuck ? 'Deny the action that failed first' : undefined}
            onDiscard={answering(() => void actions.discardChanges())}
            apps={keepApps}
            onOpen={onOpenOutput && keeping ? (gadgetId) => onOpenOutput(keptOutput([...chat.items, ...chat.pinned], keeping, gadgetId, keepApps.find((app) => app.gadgetId === gadgetId)?.title)) : undefined}
            open={keepOpen.has(keepKey(chat.keep))}
            onToggle={() => chat.keep && disclosure.toggle(keepKey(chat.keep))}
          />
        ),
      })
    }
  }

  return (
    <ChatLayout
      header={header}
      headerEnd={headerEnd}
      dock={(
        <InteractionDock
          items={dockItems}
          approveAll={!restricted && approvableCount >= 2 ? { onApprove: handleApproveAll, busy: approvingAll } : undefined}
        />
      )}
      composer={<><WorkspaceStorageNotice storageBytes={workspace?.storageBytes} className="mb-2" />{composerElement}</>}
    >
      {chat.status === 'ready' && (
        <MessageList
          ref={list}
          messages={messages}
          streaming={chat.activity !== undefined}
          history={history}
        >
          {/* Stationary `32px` mascot + status header up top with expandable trace directly beneath
              it; mascot animates out first before switching to the trace toggle and starting the
              streaming reply on a new line. */}
          <LiveTurn
            beforeWorking={beforeWorking}
            beforeExiting={mascotExit.hiding && mascotExit.slot === 'before'}
            afterWorking={afterWorking}
            afterExiting={mascotExit.hiding && mascotExit.slot === 'after'}
            status={chat.activity}
            beforeSteps={closingBefore}
            beforeOpen={showingBefore}
            beforeInstant={handingOver || handover.promoted}
            beforeTraceToggle={beforeTraceToggle}
            onToggleTrace={toggleLiveThinking}
            draft={showingDraft ? <AssistantDraft text={writingEntry.text} parts={writingEntry.parts} /> : undefined}
            afterSteps={stepsAfterDraft}
            afterOpen={showingAfter}
            afterInstant={handover.promoted}
            toggledSteps={toggledWork}
            onToggleStep={disclosure.toggle}
            startOpen={stepsOpen}
            collapseWhenIdle={writingReply || feedPinned.length > 0 || Boolean(chat.actionError) || Boolean(notice)}
            panelId={livePanelId}
          />
          {/* Non-blocking turn artefacts (`OutputCard`, `HookCard`) stay at the end of the turn;
              interactive cards (`KeepChangesCard`, pending approvals/connections/web fetches) float
              directly above the composer in `InteractionDock`. */}
          <LiveRows>
            {feedPinned.map((item) => (
              <LiveRows.Row key={item.key} id={item.key}>
                <ChatItemView item={item} disclosure={disclosure} handlers={handlers} restricted={restricted} suppressPreview={suppressPreview} automatic={automatic} />
              </LiveRows.Row>
            ))}
            {chat.actionError && <LiveRows.Row key="action-error"><MessageBubble role="error">{chat.actionError}</MessageBubble></LiveRows.Row>}
            {notice && <LiveRows.Row key="notice"><p role="status" className="px-2 text-sm text-kumo-subtle">{notice}</p></LiveRows.Row>}
          </LiveRows>
        </MessageList>
      )}
      {chat.status !== 'ready' && (
        <MessageList messages={[]}>
          {chat.status === 'failed'
            ? <MessageBubble role="error">{chat.message}</MessageBubble>
            : gone
              ? <span role="status" className="text-sm text-kumo-subtle">This chat was deleted.</span>
              : sentFirst
                // Just sent from the page before, drawn as it was there while the history is read.
                ? <><UserMessage {...sentFirst} /><AssistantPresence working status={THINKING} /></>
                : <span role="status" className="appears-late text-sm text-kumo-subtle">Loading conversation…</span>}
        </MessageList>
      )}
      {/* Only while it is open, as what it says is read afresh for it. */}
      {outOfCredits && <OutOfCredits onClose={() => setCreditsShown({ open: false, seen: ranOut })} />}
      {/* Only while it is open, as what it lists is read afresh for it. */}
      {adding && (
        <AddConnection workspaceId={workspaceId} open start={adding} onOpenChange={changeAdding} to="this chat" onAdded={onAdded} />
      )}
      {linkForm && <ConnectResource {...linkForm} />}
    </ChatLayout>
  )
}
