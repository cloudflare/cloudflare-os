import { memo } from 'react'
import { AGENT_SPAWNER_CONNECTION_ID, AI_MODEL_CONNECTION_ID, type ChatActivitySpan } from '@gadgets/workshop-shared/api'
import { activityTitleKey } from '@gadgets/workshop-shared/chat-activity'
import { ActionCard } from '@/blocks/ActionCard'
import type { FormatIconName } from '@/components/FormatIcon'
import type { PinSource } from '@/blocks/pinDrag'
import { AssistantMessage, type MessageFiles } from '@/blocks/AssistantMessage'
import { CompactionSummary } from '@/blocks/CompactionSummary'
import { ConnectionRequestCard } from '@/blocks/ConnectionRequestCard'
import { WebFetchRequestCard } from '@/blocks/WebFetchRequestCard'
import { ErrorMessage } from '@/blocks/ErrorMessage'
import { FeedDivider } from '@/blocks/FeedDivider'
import { HookCard } from '@/blocks/HookCard'
import { messageInfo, thinkingOf } from '@/blocks/messageInfo'
import { OutputCard } from '@/blocks/OutputCard'
import { SystemRow, type SystemRowProps } from '@/blocks/SystemRow'
import { UserMessage } from '@/blocks/UserMessage'
import { WorkRollup } from '@/blocks/WorkRollup'
import type { ActionResult } from '@/blocks/usePending'
import { useDevMode } from '@/hooks/useDevMode'
import { useThinkingDisplay } from '@/hooks/useThinkingDisplay'
import type { ActionItem, AssistantItem, ChatAttachment, ChatItem, ConnectionItem, ItemFocus, MessagePart, NoticeItem, OutputItem, UserItem } from './chatItems'
import { actionRequestKey, cardShownKeys, isCardExpanded, toggleCardExpanded } from './cardShown'
import { useOpenKeys, type DisclosureStore } from './DisclosureStore'
import { isThinkingShown, thinkingKeys, toggleThinking } from './thinkingShown'

/** What the rows of a chat can ask for. One object for the whole chat, so rows are not rendered again for it. */
export type ChatItemHandlers = {
  /** A message as the server sent it, written out in full, where it can be. */
  rawMessage: (sequence: number) => string | undefined
  /**
   * What is known of something a message mentions beyond its name, for the card over its chip:
   * what a skill is for, where the workspace still offers it. Asked as the card is about to show.
   */
  describeMention?: (part: MessagePart) => { description?: string; facts?: readonly string[] } | undefined
  /** Marks the chat unread from a message on. Left out where that is not the viewer's to do. */
  onMarkUnread?: (item: UserItem | AssistantItem) => void
  onOpenAttachment: (attachment: ChatAttachment) => void
  /** Fetches a file sent in the chat, for a glimpse of it on its tile. */
  loadAttachment?: (id: string) => Promise<Uint8Array>
  /** The files a reply refers to by `worktree://`, as it pinned them; nothing where it pinned none. */
  messageFiles?: (item: AssistantItem) => MessageFiles | undefined
  onOpenOutput: (output: OutputItem) => void
  /** Shows what a message says its sender was looking at: the gadget, at the spot in it. Left out, its focus only says so. */
  onOpenFocus?: (focus: ItemFocus) => void
  /** What the gadgets the messages' focuses name were made as, by gadget, for each to be drawn as the pane draws it (`focusIconsOf`). */
  focusIcons?: Readonly<Record<number, FormatIconName>>
  /** An output's own page, for its card to link to so that it can be opened in another tab. */
  outputHref?: (output: OutputItem) => string
  /** What dragging an output's card to the sidebar pins, for one that can be pinned (`appPinSource`). */
  outputPin?: (output: OutputItem) => Omit<PinSource, 'from'> | undefined
  /**
   * Shows what an action changes beside the chat, as its connection's own code draws it, where it
   * draws it (`hasGadgetUi`, or the item the action names); nothing where it does not.
   */
  previewOf?: (action: ActionItem) => (() => void) | undefined
  /**
   * Service or resource-type mark for each workspace connection ID, for action card headers.
   * Absent or missing IDs fall back to the generic shield icon.
   */
  actionServices?: ReadonlyMap<number, { name: string; logoUrl?: string }>
  /** On-demand gatekeeper card preview state for a pending action (availability, loaded HTML or failure, default open). */
  actionCardOf?: (item: ActionItem) => {
    available: boolean
    html?: string
    error?: string
    onRetry?: () => void
    defaultOpen: boolean
  } | undefined
  /** Approves it; one that creates something (`ActionItem.creation`) asks first where. */
  onApprove: (action: ActionItem) => ActionResult
  onDeny: (actionId: number) => ActionResult
  /** Approves its kind of action from now on (`ActionItem.rule`). Left out where no rule would apply to it: a chat not in Review. */
  onAlwaysApprove?: (rule: NonNullable<ActionItem['rule']>) => ActionResult
  onHookEnabledChange: (hookId: number, enabled: boolean) => ActionResult
  /** Sets up what an agent asked to be connected to (`SetUpConnection`). */
  onSetUpConnection: (request: ConnectionItem) => ActionResult
  onDenyConnection: (requestId: string) => ActionResult
  /** Warning shown on pending connection requests that would block existing collaborators. */
  connectionWarning?: (request: ConnectionItem) => { title: string; description?: string } | undefined
  onApproveWebFetch: (requestIds: readonly string[]) => ActionResult
  onDenyWebFetch: (requestId: string) => ActionResult
  /** Sends what a view in an answer suggested, as the viewer's message; resolves to whether it went. */
  onSendSuggestion?: (message: string) => Promise<boolean>
  /**
   * What a compaction left the agent to work from, as Markdown, by where it cut
   * (`DividerItem.compactedTo`): read as its divider is opened. Left out, the divider only marks
   * the place.
   */
  compactionSummary?: (compactedTo: number) => Promise<string>
  /**
   * Whether the connection to the backend is down, which asking says to the user: what a row
   * would have to read to open is then left shut.
   */
  blocked?: () => boolean
  onRetry: () => ActionResult
  onContinue: () => ActionResult
  /** Notifies the session when a settled unnamed multi-step trace enters the viewport. */
  onActivityVisible?: (span: ChatActivitySpan) => void
}

export type ChatItemViewProps = {
  item: ChatItem
  disclosure: DisclosureStore
  handlers: ChatItemHandlers
  /** The workspace has read restricted data, which skips previews and shows waiting requests verbatim. */
  restricted?: boolean
  /** Holds off mounting card/sidebar previews while workspace restriction metadata is still loading. */
  suppressPreview?: boolean
  /** The chat is in Auto, so an action it waits on is one its organization requires approval for. */
  automatic?: boolean
  /** The row carries on from the message before it, or is carried on by the one after (`continuesRun`). */
  joinsAbove?: boolean
  joinsBelow?: boolean
  /**
   * A reply that arrived while the steps behind it were showing: how it came about is open above it, as they
   * were, until it is put away, and is there already as it arrives.
   */
  tracedWhileShown?: boolean
}

const NOTICE_ICONS: Record<NoticeItem['notice'], SystemRowProps['icon']> = {
  callback: 'code',
  unknown: 'info',
}

// Extracts one plain summary line from trusted gatekeeper prose for a sidebar-preview tile.
const sidebarSummaryHeadline = (description: string, fallbackTitle: string): string => {
  const firstLine = description.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0)
  if (!firstLine) return fallbackTitle
  const plain = firstLine
    .replace(/^#+\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(^|[^\w])([*_])(?=\S)(.+?)(?<=\S)\2(?=[^\w]|$)/g, '$1$3')
    .replace(/\.$/, '')
    .trim()
  return plain || fallbackTitle
}

/**
 * One row of the conversation, as the block for its kind. Memoized: items keep their identity
 * while a reply streams in, so the conversation above it is not rendered again for every piece of
 * text that arrives.
 */
export const ChatItemView = memo(function ChatItemView({ item, disclosure, handlers, restricted, suppressPreview, automatic, joinsAbove, joinsBelow, tracedWhileShown }: ChatItemViewProps) {
  // A reply's row also remembers whether how it came about was shown or put away, and which steps behind it
  // were opened or put away, for when its details are shown.
  const thinking = thinkingKeys(item.key)
  const summaryKeys = thinkingKeys(`trace-summary:${item.key}`)
  const rollupKeys = thinkingKeys(`rollup-open:${item.key}`)
  const actionRequest = item.kind === 'action' ? actionRequestKey(item.actionId) : undefined
  const actionCardKeys = item.kind === 'action' ? cardShownKeys(item.actionId) : undefined
  const watchedKeys = item.kind === 'assistant'
    ? [item.key, thinking.shown, thinking.hidden, summaryKeys.shown, summaryKeys.hidden, ...item.trace.map(({ key }) => key)]
    : item.kind === 'rollup'
      ? [item.key, rollupKeys.shown, rollupKeys.hidden, summaryKeys.shown, summaryKeys.hidden, ...item.trailingTrace.map(({ key }) => key)]
      : actionRequest && actionCardKeys
        ? [actionRequest, actionCardKeys.shown, actionCardKeys.hidden]
        : [item.key]
  const open = useOpenKeys(disclosure, watchedKeys)
  const isOpen = open.has(actionRequest ?? item.key)
  const toggle = () => disclosure.toggle(actionRequest ?? item.key)
  const joins = { above: joinsAbove, below: joinsBelow }
  const devMode = useDevMode()
  // How a reply came about is above it unless it was put away, or, where thinking is hidden, until
  // it is opened by its brain button — except a reply that arrived while the live steps were open,
  // which keeps the trace it was handed until put away. Its steps are each open where thinking is
  // expanded, and otherwise one line each.
  const [thinkingDisplay] = useThinkingDisplay()
  const thinkingByDefault = thinkingDisplay !== 'hidden' || tracedWhileShown === true
  const stepsOpen = thinkingDisplay === 'expanded'
  // In developer mode, what else a message's more menu copies.
  const developerCopies = devMode ? { id: String(item.id), json: () => handlers.rawMessage(item.id) } : undefined

  switch (item.kind) {
    case 'user': {
      const { focus } = item
      return (
        <UserMessage
          parts={item.parts}
          describe={handlers.describeMention}
          attachments={item.attachments}
          focus={focus && { ...focus, icon: handlers.focusIcons?.[focus.gadgetId] }}
          onOpenFocus={focus && handlers.onOpenFocus && (() => handlers.onOpenFocus?.(focus))}
          from={item.from}
          unread={item.unread}
          onOpenAttachment={(id) => {
            const attachment = item.attachments.find((candidate) => candidate.id === id)
            if (attachment) handlers.onOpenAttachment(attachment)
          }}
          loadAttachment={handlers.loadAttachment}
          joins={joins}
          onMarkUnread={handlers.onMarkUnread && (() => handlers.onMarkUnread?.(item))}
          developerCopies={developerCopies}
          details={{ open: isOpen, onToggle: toggle, ...messageInfo({ sender: item.from, sentAt: item.sentAt }) }}
        />
      )
    }
    case 'assistant':
      return (
        <AssistantMessage
          text={item.text}
          parts={item.parts}
          onSendSuggestion={handlers.onSendSuggestion}
          files={handlers.messageFiles?.(item)}
          joins={joins}
          onMarkUnread={handlers.onMarkUnread && (() => handlers.onMarkUnread?.(item))}
          developerCopies={developerCopies}
          details={{
            open: isOpen,
            onToggle: toggle,
            ...messageInfo({
              sender: item.sender,
              sentAt: item.sentAt,
              reply: true,
              workedFor: devMode ? item.workedFor : undefined,
            }),
          }}
          thinking={item.trace.length > 0
            ? {
                open: isThinkingShown(open, thinking, thinkingByDefault),
                onToggle: () => toggleThinking(disclosure, thinking, thinkingByDefault),
                content: thinkingOf({
                  steps: item.trace,
                  toggledSteps: open,
                  onToggleStep: disclosure.toggle,
                  startOpen: stepsOpen,
                  summary: item.traceSpan
                    ? {
                        label: item.traceTitle ?? `Worked through ${item.trace.length} steps`,
                        stepCount: item.traceTitle ? item.trace.length : undefined,
                        animated: Boolean(item.traceTitle),
                        open: isThinkingShown(open, summaryKeys, stepsOpen || tracedWhileShown === true),
                        onToggle: () => toggleThinking(disclosure, summaryKeys, stepsOpen || tracedWhileShown === true),
                        seenKey: activityTitleKey(item.traceSpan),
                        onSeen: !item.traceTitle && handlers.onActivityVisible
                          ? () => handlers.onActivityVisible?.(item.traceSpan!)
                          : undefined,
                      }
                    : undefined,
                }),
                shownAlready: tracedWhileShown,
              }
            : undefined}
        />
      )
    case 'rollup': {
      const rollupDefaultOpen = stepsOpen || tracedWhileShown === true
      const rollupOpen = isThinkingShown(open, rollupKeys, rollupDefaultOpen)
      const trailingSummary = item.trailingTraceSpan
        ? {
            label: item.trailingTraceTitle ?? `Worked through ${item.trailingTrace.length} steps`,
            stepCount: item.trailingTraceTitle ? item.trailingTrace.length : undefined,
            animated: Boolean(item.trailingTraceTitle),
            open: isThinkingShown(open, summaryKeys, rollupDefaultOpen),
            onToggle: () => toggleThinking(disclosure, summaryKeys, rollupDefaultOpen),
            seenKey: activityTitleKey(item.trailingTraceSpan),
            onSeen: !item.trailingTraceTitle && handlers.onActivityVisible
              ? () => handlers.onActivityVisible?.(item.trailingTraceSpan!)
              : undefined,
          }
        : undefined
      return (
        <WorkRollup
          title={item.title}
          stepCount={item.stepCount}
          errorCount={item.errorCount}
          open={rollupOpen}
          onToggle={() => toggleThinking(disclosure, rollupKeys, rollupDefaultOpen)}
          seenKey={activityTitleKey(item.rollupSpan)}
          onSeen={!item.title && handlers.onActivityVisible
            ? () => handlers.onActivityVisible?.(item.rollupSpan)
            : undefined}
        >
          {item.entries.map((entry, idx) => (
            <ChatItemView
              key={entry.key}
              item={entry}
              disclosure={disclosure}
              handlers={handlers}
              restricted={restricted}
              suppressPreview={suppressPreview}
              automatic={automatic}
              joinsAbove={idx > 0}
              joinsBelow={idx < item.entries.length - 1}
            />
          ))}
          {item.trailingTrace.length > 0 && thinkingOf({
            steps: item.trailingTrace,
            toggledSteps: open,
            onToggleStep: disclosure.toggle,
            startOpen: stepsOpen,
            summary: trailingSummary,
          })}
        </WorkRollup>
      )
    }
    case 'output':
      return (
        <OutputCard
          title={item.title}
          kind={item.type}
          draft={item.draft}
          waits={!automatic}
          format={item.format}
          href={handlers.outputHref?.(item)}
          onOpen={() => handlers.onOpenOutput(item)}
          pin={handlers.outputPin?.(item)}
        />
      )
    case 'action': {
      // Its resource, or the item of it it changes, opens it beside the chat where that can be drawn.
      const onPreview = handlers.previewOf?.(item)
      // Named by the item where that is what opens, as a folder's title is on each of its files' changes.
      const resource = onPreview && item.location ? { title: item.location.label } : item.resource
      const service = item.gatekeeperId === undefined ? undefined : handlers.actionServices?.get(item.gatekeeperId)
      const cardPreview = handlers.actionCardOf?.(item)
      const hasCardPreview = cardPreview?.available === true
      const cardDefault = cardPreview?.defaultOpen === true
      const cardOpen = hasCardPreview && actionCardKeys ? isCardExpanded(open, actionCardKeys, cardDefault) : undefined
      const onCardToggle = hasCardPreview && actionCardKeys ? () => toggleCardExpanded(disclosure, actionCardKeys, cardDefault) : undefined
      const sidebarPreview = item.state === 'pending' && !item.kept && !item.goesAhead && !hasCardPreview && onPreview
        ? {
            headline: sidebarSummaryHeadline(item.description, item.title),
            detail: resource?.title,
            onOpen: onPreview,
          }
        : undefined
      const request = {
        title: item.title,
        description: item.description,
        resource: resource && { ...resource, onOpen: onPreview },
        service,
        fields: item.fields,
        hasCardPreview,
        cardHtml: cardPreview?.html,
        cardError: cardPreview?.error,
        onCardRetry: cardPreview?.onRetry,
        cardOpen,
        onCardToggle,
        sidebarPreview,
        // Suppress previews across every state when restricted or while live policy is loading,
        // while reserving the sensitive-data approval warning banner for actions awaiting decision.
        suppressPreview: suppressPreview === true || restricted === true,
        open: isOpen,
        onToggle: toggle,
      }
      if (item.state !== 'pending') {
        return <ActionCard {...request} state={item.state} resolution={item.resolution ?? ''} />
      }
      // Kept already, and waiting only for what it changes to be created: nothing is asked. Once
      // that is created, one that then failed is answered below, as nothing else decides it.
      if (item.kept && !item.failure) return <ActionCard {...request} state="queued" incomplete={item.incomplete} />
      // Applied by the chat itself, in Auto: nothing is asked, by it or about it.
      if (item.goesAhead) return <ActionCard {...request} state="queued" automatic incomplete={item.incomplete} />
      // Kept with the chat's changes, which the end of the conversation asks about once. One that
      // could not be applied is answered here, on its own: keeping would only fail on it again, and
      // denying it leaves the rest to be kept.
      if (item.waitsForKeep && !item.failure) return <ActionCard {...request} state="queued" required={automatic && item.needsApproval} incomplete={item.incomplete} restricted={restricted} />
      const { rule } = item
      const { onAlwaysApprove } = handlers
      return (
        <ActionCard
          {...request}
          state="pending"
          incomplete={item.incomplete}
          restricted={restricted}
          failure={item.failure?.message}
          onApprove={item.failure?.retryable === false ? undefined : () => handlers.onApprove(item)}
          onDeny={() => handlers.onDeny(item.actionId)}
          onAlwaysApprove={rule && !item.failure && onAlwaysApprove ? () => onAlwaysApprove(rule) : undefined}
        />
      )
    }
    case 'hook': {
      const { hookId } = item
      return (
        <HookCard
          title={item.title}
          description={item.description}
          resource={item.resource}
          enabled={item.enabled}
          onEnabledChange={hookId === undefined ? undefined : (enabled) => handlers.onHookEnabledChange(hookId, enabled)}
        />
      )
    }
    case 'connection': {
      // An agent or a model is asked for as a connection is, under a name of the kernel's that nobody is told.
      const own = item.vendorId === AGENT_SPAWNER_CONNECTION_ID ? 'agent' : item.vendorId === AI_MODEL_CONNECTION_ID ? 'model' : undefined
      const request = { vendorName: item.vendorName, own, logoUrl: item.logoUrl, scope: item.scope, reason: item.reason } as const
      return item.state === 'pending'
        ? (
          <ConnectionRequestCard
            {...request}
            warning={handlers.connectionWarning?.(item)}
            state="pending"
            onSetUp={() => handlers.onSetUpConnection(item)}
            onDeny={() => handlers.onDenyConnection(item.requestId)}
          />
        )
        : <ConnectionRequestCard {...request} state={item.state} />
    }
    case 'webFetch': {
      if (item.state !== 'pending') return <WebFetchRequestCard url={item.url} state={item.state} />
      const { requestId, others } = item
      return (
        <WebFetchRequestCard
          url={item.url}
          state="pending"
          restricted={restricted}
          onApprove={() => handlers.onApproveWebFetch([requestId])}
          onDeny={() => handlers.onDenyWebFetch(requestId)}
          approveAll={others && { count: others.length + 1, onApprove: () => handlers.onApproveWebFetch([...others, requestId]) }}
        />
      )
    }
    case 'notice':
      return <SystemRow icon={NOTICE_ICONS[item.notice]} detail={item.detail}>{item.text}</SystemRow>
    case 'divider': {
      const { compactedTo } = item
      const readSummary = handlers.compactionSummary
      if (compactedTo === undefined || !readSummary) return <FeedDivider>{item.label}</FeedDivider>
      return (
        <FeedDivider
          details={{
            open: isOpen,
            // Opened while the connection is down, it would only fail to read: it stays shut, and the app says why.
            onToggle: () => (isOpen || !handlers.blocked?.()) && toggle(),
            content: <CompactionSummary load={() => readSummary(compactedTo)} kept={item.kept} />,
          }}
        >
          {item.label}
        </FeedDivider>
      )
    }
    case 'error':
      return (
        <ErrorMessage
          variant={item.usageLimit ? 'usageLimit' : item.recovery === 'elsewhere' ? 'storageFull' : 'error'}
          onRetry={item.recovery === 'retry' ? handlers.onRetry : undefined}
          onContinue={item.recovery === 'continue' ? handlers.onContinue : undefined}
        >
          {item.text}
        </ErrorMessage>
      )
  }
})
