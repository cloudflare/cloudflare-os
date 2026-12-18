import { AI_MODEL_CONNECTION_ID, type ActionLogEntry, type AiChatAuthorInfo, type AiChatMessage, type AiToolCall, type ChatActivitySpan, type GadgetFocus, type MessageFocus, type ModelKind, type OutputIcon } from '@gadgets/workshop-shared/api'
import { activityTitleKey, extractThoughtSummary } from '@gadgets/workshop-shared/chat-activity'
import type { ActionField, ActionKind } from '@gadgets/workshop-shared/gatekeeper'
import type { AnswerPart } from '@/blocks/AssistantMessage'
import { webUrl } from '@gadgets/ui'
import { answerParts } from './answerParts'
import { toolIcon, toolLabel, toolSections, type ToolIcon, type ToolSection } from './toolCalls'

type Message<T extends AiChatMessage['type']> = Extract<AiChatMessage, { type: T }>

/** A stretch of a user's message: plain text, or something they mentioned, drawn as a chip. */
export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'capsule'; title: string; url?: string; snippet?: string }
  | { type: 'format'; noun: string; icon: OutputIcon }
  | { type: 'command'; name: string }

/** A file sent in a message; `oid` is the blob its bytes are read from, which one from before files had blobs has none of. */
export type ChatAttachment = { id: string; oid?: string; name: string; mimeType: string; size: number; content?: Uint8Array }

/**
 * What the sender of a message was looking at as they sent it, which the agent was told
 * (`MessageFocus`): a gadget, or a connection shown in a gadget's place, by the title it had then,
 * and the spot in it where its page had said one.
 */
export type ItemFocus = { gadgetId: number; title: string; spot?: GadgetFocus }

/** A focus as a row has it, from one as a message, or a steer that waits, carries it. */
export const itemFocus = ({ gadgetId, gadgetTitle, spot }: MessageFocus & { gadgetTitle: string }): ItemFocus => ({ gadgetId, title: gadgetTitle, ...(spot && { spot }) })

/** The external resource something acted on or read, linked when it has a web address. */
export type ResourceLink = { title: string; url?: string }

/** What a created gadget is, when its blueprint declared a format. */
export type OutputFormat = { noun: string; icon: OutputIcon }

/**
 * One step of the agent's work: a tool it called, or a resource that call read. Steps are not
 * part of the conversation; they are what can be looked into while a reply is being worked on.
 */
export type ToolEntry =
  | {
      type: 'call'
      key: string
      icon: ToolIcon
      label: string
      error?: string
      /** What the agent thought before this step, when it said nothing to the user. */
      reasoning?: string
      sections: ToolSection[]
      /** Still being written or run. */
      running?: boolean
    }
  | { type: 'observation'; key: string; label: string; resource?: ResourceLink; description: string; fields: ActionField[] }

/**
 * One thing in the making of a reply: a step taken, what was thought before something was said
 * (`running` while it is still being thought), or the reply as far as it has been drafted.
 */
export type WorkEntry =
  | ToolEntry
  | { type: 'thinking'; key: string; text: string; label?: string; running?: boolean }
  | { type: 'writing'; key: string; text: string; parts?: AnswerPart[] }

/** One thing that led to a message that was written: a step taken, or what was thought. */
export type TraceEntry = Exclude<WorkEntry, { type: 'writing' }>

type Row = {
  /** The sequence of the message the row comes from; the first, when it spans several. */
  id: number
  /** Unique in the chat and stable while the row exists, for React and for remembering what is open. */
  key: string
}

export type UserItem = Row & {
  kind: 'user'
  /** The message as it was sent. */
  text: string
  /** What was written, with what it mentions where it names them. */
  parts: MessagePart[]
  attachments: ChatAttachment[]
  /** What they were looking at as they sent it, where the message says. */
  focus?: ItemFocus
  /** Who sent it, when that is not the person looking: a collaborator, or a gadget that prompted the agent. */
  from?: string
  /** Sent while the agent was working, which has not read it yet. */
  unread?: boolean
  /** When it joined the conversation. Absent while the agent has not read it. */
  sentAt?: Date
}
export type AssistantItem = Row & {
  kind: 'assistant'
  text: string
  /** It in order: its prose, and the live views it drew (`answerParts`). */
  parts: AnswerPart[]
  /** The model that wrote it. */
  sender: string
  sentAt: Date
  /**
   * How long, in milliseconds, since the message before it that a person sent or the agent said: what
   * it took to make it, give or take the wait to be read. Absent where there is no such message.
   */
  workedFor?: number
  /**
   * How it came about: the steps taken since the message before it, then what was thought just
   * before it was said. Not part of the conversation; there for whoever asks about the message.
   */
  trace: TraceEntry[]
  /** Sequence span for settled multi-step work in `trace` (2+ tool/observation steps). */
  traceSpan?: ChatActivitySpan
  /** Quick-model summary title for `traceSpan`, when persisted or resolved by the server. */
  traceTitle?: string
}
/**
 * A settled multi-phase turn (3+ work-bearing assistant steps) collapsed into one quiet summary
 * row above the final answer, holding intermediate updates, their phases, and any trailing work
 * steps that ran right before the final answer.
 */
export type TurnRollupItem = Row & {
  kind: 'rollup'
  /** Key of the final reply whose `trailingTrace` was moved into this rollup. */
  finalKey: string
  /** Intermediate assistant replies and their phases folded into this turn summary. */
  entries: AssistantItem[]
  /** Work steps that ran right before the final answer (pulled off the final reply). */
  trailingTrace: TraceEntry[]
  /** Span for `trailingTrace` when it qualifies for its own phase title once expanded. */
  trailingTraceSpan?: ChatActivitySpan
  trailingTraceTitle?: string
  /** Total steps across all folded entries and `trailingTrace`. */
  stepCount: number
  /** Number of failed tool calls across all folded steps. */
  errorCount: number
  /** Whole-turn span for `Overseer.nameChatActivity` (`kind: 'rollup'`). */
  rollupSpan: ChatActivitySpan
  /** Quick-model whole-turn summary title once hydrated or generated. */
  title?: string
}
export type OutputItem = Row & {
  kind: 'output'
  workpieceId: number
  title: string
  type: 'gadget' | 'worktree'
  /** Created in this chat and not accepted yet. */
  draft: boolean
  format?: OutputFormat
}
export type ActionItem = Row & {
  kind: 'action'
  actionId: number
  title: string
  description: string
  resource?: ResourceLink
  fields: ActionField[]
  state: 'pending' | 'approved' | 'denied'
  /** Who decided it, e.g. "Approved by Ada". */
  resolution?: string
  /** Part of what the action will send is not in its description. */
  incomplete: boolean
  /** The standing approval the user could give instead of deciding each time. */
  rule?: { gatekeeperId: number; actionKind: ActionKind }
  /**
   * It creates something in one of the user's accounts (`ActionLogEntry.creation`), which approving
   * it asks where: through the connection it creates, whose creation spec says what and on which
   * service. Only while it is pending.
   */
  creation?: { gatekeeperId: number }
  /**
   * It waits for the chat's changes to be kept, which applies it (`mergeChanges`): pending, and
   * neither waited on by the agent (`awaitDecision`), which is approved on its own, nor a creation,
   * which approving asks where. The keep asks about it, not its row.
   */
  waitsForKeep: boolean
  /**
   * Kept already, while what it changes was still to be created (`ActionLogEntry.accepted`): it
   * has left the chat's changes and applies once that is created, so it still waits, but no keep
   * asks about it, and none denies it. Never the creation itself, which is accepted with them
   * and still asks where it is to be saved.
   */
  kept: boolean
  /**
   * Why it could not be applied when last tried (`ActionLogEntry.applyError`), in words to show,
   * with that it may have gone through all the same where nobody can tell, and whether trying
   * again could work: only while pending. It is answered on its own card, as keeping the chat's
   * changes would only fail on it again.
   */
  failure?: { message: string; retryable: boolean }
  /**
   * The item of its connection it changes, as the connection's own code names it
   * (`ActionDescription.location`), which that code draws where it draws its resource.
   */
  location?: { anchor: string; label: string }
  /** Identifies which user turn this action belongs to (`'start'` for rows before the first loaded user message). */
  turnId: string
  /**
   * Whoever runs the service requires a person's approval for it (`autoApprovable` is not true),
   * so even a chat in Auto asks: only while it is pending.
   */
  needsApproval: boolean
  /** The connection it goes through (`ActionLogEntry.gatekeeperId`), where it says. */
  gatekeeperId?: number
  /**
   * The chat applies it by itself, being in Auto (`FeedContext.automatic`) and at work
   * (`agentActive`): as it is made, where the agent waits on it, else as the turn ends; one still
   * waiting after that waits on a person. Pending, with nothing a person is required for
   * (`needsApproval`, a creation), and not tried and failed. Nor one the agent waits on that Auto
   * left to a person (`FeedContext.awaited`), as it does behind another on its connection that
   * needs approval: its row asks, or nothing would. It asks nothing, and is in the conversation
   * where it was made from the start, which is where it stays once applied.
   */
  goesAhead: boolean
  /**
   * It is in the conversation where it was made, rather than under its turn until it is decided:
   * one that waits for the chat's changes to be kept, which the question about those lists, one a
   * rule or Auto applied, and one that was ever to go ahead, whatever became of it since (tried
   * and failed), so that nothing moves it, and no step of the turn has to pass it to reach the
   * reply. Under the turn is what the agent waits on, and a creation, which ask there and then.
   */
  inline: boolean
}
export type HookItem = Row & {
  kind: 'hook'
  /** Absent once the hook was deleted. */
  hookId?: number
  title: string
  description: string
  resource?: ResourceLink
  enabled: boolean
}
export type ConnectionItem = Row & {
  kind: 'connection'
  requestId: string
  vendorId: string
  vendorName: string
  logoUrl?: string
  /** What is being asked for: the kind of resource, or its address. */
  scope?: string
  /** The kind of resource asked for (`SupportedResource.urlPattern`); absent for an agent or a model. */
  resourceUrlPattern?: string
  /** Which one, as far as the agent could tell. */
  resourceUrl?: string
  /** The kind of model asked for, where it is one of the user's models. */
  modelKind?: ModelKind
  reason: string
  state: 'pending' | 'connected' | 'denied'
}
/**
 * The agent asking to fetch a page that the workspace, having read sensitive data, does not let it
 * reach on its own. The agent goes on only once every request it made is decided.
 */
export type WebFetchItem = Row & {
  kind: 'webFetch'
  requestId: string
  url: string
  state: 'pending' | 'approved' | 'denied'
  /** On the last of several waiting, the others, so all can be approved at once. */
  others?: readonly string[]
}
export type NoticeItem = Row & {
  kind: 'notice'
  notice: 'callback' | 'unknown'
  text: string
  detail?: string
}
/**
 * A point in the conversation rather than something said: the context was compacted, or a person
 * did something to the chat's changes (saved edits, accepted them, discarded them). Which model
 * wrote a message is in its details, so another taking over is not marked.
 */
export type DividerItem = Row & {
  kind: 'divider'
  marks: 'compaction' | 'changes' | 'merge' | 'revert'
  label: string
  /**
   * On a compaction, where it cut: the first sequence the agent still reads in full, which is
   * what the summary it left the agent with is read by.
   */
  compactedTo?: number
  /**
   * On a compaction, how many of the messages the conversation shows are between where it cut and
   * where it is announced, which the agent still has in full: none for one that ran on its own,
   * announced at the cut; those before the command for one asked for with `/compact`, announced
   * under it. Absent where the cut is further back than has been loaded.
   */
  kept?: number
}
export type ErrorItem = Row & {
  kind: 'error'
  text: string
  usageLimit: boolean
  /**
   * What the user can do about it. Only the chat's last error, with no agent running, has one: run
   * the turn again, get more credits and carry on, or, for a turn refused because the workspace's
   * storage is full (`WORKSPACE_TURN_QUOTA_BYTES`), which running it again cannot change, carry on
   * in another workspace.
   */
  recovery?: 'retry' | 'continue' | 'elsewhere'
}

/**
 * What an answer produced, or is waiting on the user for. These are shown under the answer, not
 * where they happened, but for an action that is in the conversation from the start
 * (`ActionItem.inline`). An approval or a connection request is one only until it is decided.
 */
export type ArtefactItem = OutputItem | HookItem | ActionItem | ConnectionItem | WebFetchItem

/** One row of the conversation. */
export type ChatItem = UserItem | AssistantItem | TurnRollupItem | ArtefactItem | NoticeItem | DividerItem | ErrorItem

/**
 * The row that says the credits ran out, by its key, where the chat ends with one and the agent is
 * not at work again: the one that offers Continue, which is what opens the way on.
 */
export const outOfCreditsAt = (items: readonly ChatItem[]): string | undefined =>
  items.findLast((item): item is ErrorItem => item.kind === 'error' && item.recovery === 'continue' && item.usageLimit)?.key

/**
 * Whether a row carries on from the one before it: a message from the same sender with nothing of
 * its own (a name) above its bubbles. Such messages are drawn as one run. Only the viewer's own
 * messages go unnamed, so only theirs run together.
 */
export const continuesRun = (before: ChatItem | undefined, item: ChatItem): boolean =>
  item.kind === 'assistant'
    ? before?.kind === 'assistant'
    : item.kind === 'user' && before?.kind === 'user' && !item.from && !before.from

/**
 * A message sent to the running agent that is not among the chat's messages: it waits to be read
 * (`unread`), or it has just been read and its message is on its way. With what its sender was
 * looking at, where it says (`focus`).
 */
export type PendingSteer = { text: string; from?: string; unread: boolean; focus?: ItemFocus }

/** What the mapping cannot read from the messages themselves. */
export type FeedContext = {
  /** The signed-in user, whose own actions read "You …". */
  viewerId?: string
  agentActive?: boolean
  /** The messages sent to the running agent that are not in `messages` yet, oldest first. */
  steers?: readonly PendingSteer[]
  /** The first sequence the agent still reads in full (`AiChatMetadata.compactedTo`). */
  compactedTo?: number
  /** The chat keeps its changes and applies its actions by itself (`AiChatMetadata.mode` is Auto). */
  automatic?: boolean
  /** The agent waits on a person's decision (`AiChatMetadata.awaitingDecision`), which Auto did not make for it. */
  awaited?: boolean
  /** Persisted or lazily resolved quick-model titles keyed by `activityTitleKey()`. */
  activityTitles?: ReadonlyMap<string, string>
  /** Formats seen while their `createGadget` call streamed, by tool call id. */
  outputFormats?: ReadonlyMap<string, OutputFormat>
  /**
   * The chat's actions not decided yet whose messages are not in `messages` (a slash command's has
   * none), oldest first, which are shown first under the conversation, with the open turn's
   * artefacts, until the messages they are in load.
   */
  waitingBefore?: readonly ActionLogEntry[]
  /**
   * The chat is a run of an agent, whose calls (`agentCallback`) are what it is asked to do, as a
   * message would be, and so are rows. In any other chat they are steps of the turn they start.
   */
  isRun?: boolean
}

/**
 * A chat's messages as rows. A turn is everything from one prompt to the next; what a turn
 * produced (outputs, hooks) or still asks the user (connection requests, and the approvals that
 * ask there and then: `ActionItem.inline` says which do not) is moved to the end of the turn, so
 * it sits under the answer however much the agent wrote afterwards. Once the user has decided, the
 * request is history and stays where it was decided: below what had been written by then, above
 * what came after.
 *
 * What a person did to the chat's changes after the answer (saved edits, accepted, discarded) is
 * about what the answer produced, so it follows the artefacts. If the agent carried on afterwards
 * it stays where it happened.
 *
 * The last turn is still open: more may be written in it, and whatever streams belongs between its
 * rows and its artefacts. So its artefacts are kept apart.
 *
 * How the agent got to its answers (the tools it called, what it read, what it thought) is not
 * part of the conversation. Only the steps taken since the last thing it said are kept, for
 * looking into while it works.
 */
export type ChatFeed = {
  /** Every closed turn in full, and the open turn's rows. */
  items: ChatItem[]
  /** The steps taken since the last message in the conversation, oldest first. */
  work: ToolEntry[]
  /** The open turn's artefacts, then what people did to its changes since its last row. */
  pinned: Array<ArtefactItem | DividerItem>
  /** Inclusive sequence span of uncommitted live `work` steps while a turn is running. */
  liveWorkSpan?: ChatActivitySpan
}

export const EMPTY_FEED: ChatFeed = { items: [], work: [], pinned: [] }

// The error the workspace ends a stopped turn with: marked `stopped`, and before it was, said in
// these words (`cancelAgent` in overseer.ts). It only says what someone did on purpose, so it is
// not shown, and there is nothing to retry.
const STOPPED_ERROR = 'User requested to stop agent.'

// What each item or step was built from. One is reused, object and all, while these are
// unchanged, so what did not change is not rendered again.
const DEPS = new WeakMap<object, readonly unknown[]>()

// `build` is given the one there was under the key, where what it is built from has changed.
type Emit<Base extends { key: string }> = <T extends Base>(key: string, deps: readonly unknown[], build: (was: T | undefined) => Omit<T, 'key'>) => T

const emitterFor = <Base extends { key: string }>(previous: readonly Base[]): Emit<Base> => {
  const known = new Map<string, Base>()
  for (const item of previous) known.set(item.key, item)

  return <T extends Base>(key: string, deps: readonly unknown[], build: (was: T | undefined) => Omit<T, 'key'>) => {
    const existing = known.get(key)
    const before = existing && DEPS.get(existing)
    if (before && before.length === deps.length && before.every((dep, index) => dep === deps[index])) return existing as T
    const item = { ...build(existing as T | undefined), key } as T
    DEPS.set(item, deps)
    return item
  }
}

const sameItems = <T,>(a: readonly T[] | undefined, b: readonly T[]) =>
  a !== undefined && a.length === b.length && a.every((item, index) => item === b[index])

const resourceOf = ({ resourceTitle, resourceUrl }: ActionLogEntry): ResourceLink | undefined =>
  resourceTitle ? { title: resourceTitle, url: webUrl(resourceUrl) } : undefined

type Mention = { position: number; length: number; part: MessagePart }

const withMentions = (text: string, mentions: Mention[]): MessagePart[] => {
  const parts: MessagePart[] = []
  let cursor = 0
  for (const { position, length, part } of mentions.toSorted((a, b) => a.position - b.position)) {
    // Overlapping spans have no meaning; stored messages predate the validation that refuses them.
    if (position < cursor || position > text.length) continue
    if (position > cursor) parts.push({ type: 'text', text: text.slice(cursor, position) })
    parts.push(part)
    cursor = position + length
  }
  if (cursor < text.length) parts.push({ type: 'text', text: text.slice(cursor) })
  return parts
}

const formatMentions = (formats: Message<'message'>['formats'], shiftFrom = Infinity, shift = 0): Mention[] =>
  (formats ?? []).map(({ position, length, noun, icon }) => ({
    position: position >= shiftFrom ? position + shift : position,
    length,
    part: { type: 'format', noun, icon },
  }))

// A gadget that prompts an agent is recorded under its owner's id, so the id alone does not say
// the viewer wrote it.
const senderOf = ({ type, id, name }: AiChatAuthorInfo, viewerId: string | undefined) =>
  type === 'user' && id === viewerId ? undefined : name

const userItem = (message: Message<'message'>, viewerId: string | undefined): Omit<UserItem, 'key'> => ({
  kind: 'user',
  id: message.sequence,
  text: message.message,
  parts: withMentions(message.message, [
    ...(message.capsules ?? []).map(({ position, length, description }): Mention => ({
      position,
      length,
      part: { type: 'capsule', title: description.title, url: webUrl(description.url), snippet: description.snippet || undefined },
    })),
    ...formatMentions(message.formats),
  ]),
  attachments: (message.attachments ?? []).map(({ id, oid, name, mimeType, size, content }) => ({
    id,
    oid,
    name: name || 'Attached file',
    mimeType,
    size,
    content,
  })),
  ...(message.focus && { focus: itemFocus(message.focus) }),
  from: senderOf(message.author, viewerId),
  sentAt: message.timestamp,
})

/**
 * A slash command as the user typed it: their words with the command back where it was. What it
 * expanded into (`generated`) is the agent's context and is not shown; only the formats it names are.
 */
const commandItem = (
  command: Message<'slashCommand'>,
  generated: Message<'message'> | undefined,
  viewerId: string | undefined,
): Omit<UserItem, 'key'> => {
  const { id, args, commandPosition } = command.request
  const name = command.skillName ?? (id.builtin ? id.commandId : undefined)
  const at = Math.min(commandPosition ?? 0, args.length)
  const before = args.slice(0, at)
  const after = args.slice(at)
  // The command was cut out of `args` along with one adjoining space, so a space goes back on
  // whichever side now runs into a word.
  const gapBefore = name && before && !/\s$/.test(before) ? ' ' : ''
  const gapAfter = name && after && !/^\s/.test(after) ? ' ' : ''
  const text = before + gapBefore + gapAfter + after
  return {
    kind: 'user',
    id: command.sequence,
    text: name ? `${before}${gapBefore}/${name}${gapAfter}${after}` : text,
    parts: withMentions(text, [
      ...(name ? [{ position: at + gapBefore.length, length: 0, part: { type: 'command', name } } as const] : []),
      ...formatMentions(generated?.formats, at, gapBefore.length + gapAfter.length),
    ]),
    attachments: [],
    from: senderOf(command.author, viewerId),
    sentAt: command.timestamp,
  }
}

type ActionLog = ActionLogEntry & { type: 'action' }

// One applied automatically says only that: its record does not tell a rule's doing from a
// chat's being in Auto, so it names neither, and reads the same whatever the chat's mode is now.
const resolutionOf = ({ state, autoApproved, resolvedBy }: ActionLog): string | undefined => {
  if (state === 'pending') return undefined
  if (autoApproved) return 'Auto-approved'
  return `${state === 'approved' ? 'Approved' : 'Denied'}${resolvedBy ? ` by ${resolvedBy.name}` : ''}`
}

// As the old Workshop says it. Whether it went through is the provider's to say, so it is checked there.
const failureOf = ({ message, retryable, outcomeUnknown }: NonNullable<ActionLog['applyError']>) => ({
  message: `Couldn’t apply this: ${message}${/[.!?]$/.test(message) ? '' : '.'}${
    outcomeUnknown ? ' It may have gone through anyway, so check before you deny it or try again.' : retryable ? '' : ' It can only be denied.'}`,
  retryable,
})

const actionItem = (
  id: number,
  log: ActionLog,
  automatic = false,
  awaited = false,
  turnId = 'start',
): Omit<ActionItem, 'key'> => {
  const { description, gatekeeperId } = log
  const state = log.state === 'rejected' ? 'denied' : log.state
  const { actionKind } = description
  // Not the creation itself, which keeping accepts with the rest while it still waits to be
  // saved: its card goes on asking where, or nothing would.
  const kept = state === 'pending' && log.accepted !== undefined && !log.creation
  return {
    kind: 'action',
    id,
    actionId: log.id,
    title: description.title,
    description: description.description,
    resource: resourceOf(log),
    fields: description.fields ?? [],
    state,
    resolution: resolutionOf(log),
    incomplete: state === 'pending' && description.descriptionIsComplete !== true,
    // Only where a rule would apply to this very action: its gatekeeper allows one for its kind.
    rule:
      state === 'pending' && gatekeeperId !== undefined && actionKind && description.autoApprovable === true
        ? { gatekeeperId, actionKind }
        : undefined,
    creation: state === 'pending' && log.creation && gatekeeperId !== undefined ? { gatekeeperId } : undefined,
    waitsForKeep: state === 'pending' && description.awaitDecision !== true && !log.creation && !kept,
    kept,
    failure: state === 'pending' && log.applyError ? failureOf(log.applyError) : undefined,
    needsApproval: state === 'pending' && description.autoApprovable !== true && !kept,
    gatekeeperId,
    goesAhead: automatic && state === 'pending' && description.autoApprovable === true && !log.creation && !log.applyError && !kept &&
      !(awaited && description.awaitDecision === true),
    inline: log.autoApproved === true || (description.awaitDecision !== true && !log.creation),
    location: description.location && { anchor: description.location.anchor, label: description.location.label },
    turnId,
  }
}

const connectionItem = (message: Message<'connectionRequest'>): Omit<ConnectionItem, 'key'> => ({
  kind: 'connection',
  id: message.sequence,
  requestId: message.requestId,
  vendorId: message.vendorId,
  vendorName: message.vendorName,
  logoUrl: message.vendorLogoUrl,
  scope: message.resourceTitle ?? message.resourceUrl,
  resourceUrlPattern: message.resourceUrlPattern,
  resourceUrl: message.resourceUrl,
  // The kernel names a model's kind as the kind of resource asked for.
  modelKind: message.vendorId !== AI_MODEL_CONNECTION_ID ? undefined
    : message.resourceTypeId === 'decision' ? 'decision' : 'language',
  reason: message.reason,
  state: message.state === 'accepted' ? 'connected' : message.state,
})

const webFetchItem = (message: Message<'webFetchRequest'>, others: readonly string[] | undefined): Omit<WebFetchItem, 'key'> => ({
  kind: 'webFetch',
  id: message.sequence,
  requestId: message.requestId,
  url: message.url,
  state: message.state,
  others,
})

type CallEntry = Extract<ToolEntry, { type: 'call' }>
type ObservationEntry = Extract<ToolEntry, { type: 'observation' }>
type ThinkingEntry = Extract<WorkEntry, { type: 'thinking' }>

const callEntry = (call: AiToolCall, reasoning: string | undefined): Omit<CallEntry, 'key'> => ({
  type: 'call',
  icon: toolIcon(call.toolName),
  label: toolLabel(call),
  error: call.error,
  reasoning,
  sections: toolSections(call),
})

const observationEntry = (log: ActionLogEntry & { type: 'observation' }): Omit<ObservationEntry, 'key'> => ({
  type: 'observation',
  label: `Read ${log.description.title || log.resourceTitle || 'a resource'}`,
  resource: resourceOf(log),
  description: log.description.description,
  fields: log.description.fields ?? [],
})

type CreationState = 'pending' | 'merged' | 'reverted'

// What people do to the changes, which is said after the turn's cards rather than among them, or,
// for the record of an action they denied, not said at all: the turn does not go on from one.
const isAct = (message: AiChatMessage) =>
  message.type === 'merge' || message.type === 'revert' || message.type === 'actionDenied' ||
  (message.type === 'changes' && message.author.type === 'user')

// A prompt, which starts the next turn: anything but a steer from a person, a slash command, or the
// first of the calls delivered to the agent at once (as `closeTurn` is called for below).
const opensTurn = (message: AiChatMessage, previous: AiChatMessage | undefined) =>
  message.type === 'slashCommand' ||
  (message.type === 'message' && message.author.type !== 'agent' && !message.steered) ||
  (message.type === 'agentCallback' && previous?.type !== 'agentCallback')

/**
 * Whether each gadget a chat created is still a draft. A creation is recorded by a `changes`
 * message; a later merge accepts it and a revert covering it deletes the gadget.
 */
const creationStates = (messages: AiChatMessage[]) => {
  const states = new Map<number, CreationState>()
  const merges: number[] = []
  let proposed: { sequence: number; gadgets: number[] }[] = []
  const settle = (state: CreationState, covers: (sequence: number) => boolean) => {
    for (const { sequence, gadgets } of proposed) if (covers(sequence)) gadgets.forEach((gadget) => states.set(gadget, state))
    proposed = proposed.filter(({ sequence }) => !covers(sequence))
  }

  for (const message of messages) {
    if (message.type === 'changes') {
      const gadgets = (message.createdGadgets ?? []).map(({ gadgetId }) => gadgetId)
      gadgets.forEach((gadget) => states.set(gadget, 'pending'))
      proposed.push({ sequence: message.sequence, gadgets })
    } else if (message.type === 'merge') {
      merges.push(message.sequence)
      settle('merged', (sequence) => sequence <= message.mergeThrough)
    } else if (message.type === 'revert') {
      settle('reverted', (sequence) => sequence >= message.revertFrom)
    }
  }
  // The record of a creation may not be loaded; a merge after the call accepted it all the same.
  return (gadget: number, createdAt: number): CreationState =>
    states.get(gadget) ?? (merges.some((sequence) => sequence > createdAt) ? 'merged' : 'pending')
}

/** What a call made that the user can open, if it made something. */
const creationOf = (
  call: AiToolCall,
  stateOf: (gadget: number) => CreationState,
): Pick<OutputItem, 'workpieceId' | 'title' | 'type' | 'draft'> | undefined => {
  if (call.toolName === 'createWorktree') {
    // A worktree is private to its chat for life: there is nothing to accept, so it is never a draft.
    return call.output && !call.error
      ? { workpieceId: call.output.worktreeId, title: call.input.title, type: 'worktree', draft: false }
      : undefined
  }
  if (call.toolName !== 'createGadget' || !call.output || call.error) return undefined
  const state = stateOf(call.output.gadgetId)
  // A creation that was discarded opens nothing, so it stays an ordinary step.
  if (state === 'reverted') return undefined
  return { workpieceId: call.output.gadgetId, title: call.input.title, type: 'gadget', draft: state === 'pending' }
}

// Edits alone are not said: the server writes what is typed into a message whenever it needs it
// (as the gadget beside the chat loads again), so one says nothing of when anyone did anything, and
// what is waiting to be kept says them already.
const changesText = (message: Message<'changes'>, actor: string) => {
  if (message.mainlineMerge) return `${actor} brought in the latest accepted changes`
  if (message.createdGadgets?.length) return `${actor} created ${message.createdGadgets.map(({ title }) => `“${title}”`).join(', ')}`
  if (message.blueprintMerges?.length) return `${actor} proposed updating to ${message.blueprintMerges.map(({ title }) => `“${title}”`).join(', ')}`
  return undefined
}

// What a keep kept, by the gadgets it made commits for, named where the conversation made them:
// two by name, more or any it does not name counted, and none, as for a keep of nothing but
// connections, not said.
const keptText = (message: Message<'merge'>, actor: string, titles: ReadonlyMap<number, string>) => {
  const gadgets = [...new Set(message.commits.map(({ gadgetId }) => gadgetId))]
  const named = gadgets.flatMap((gadgetId) => titles.get(gadgetId) ?? [])
  if (gadgets.length === 0 || (gadgets.length === 1 && named.length === 0)) return `${actor} kept changes`
  if (gadgets.length > 2 || named.length < gadgets.length) return `${actor} kept changes to ${gadgets.length} gadgets`
  return `${actor} kept changes to ${named.map((title) => `“${title}”`).join(' and ')}`
}

/**
 * Maps a chat's loaded messages, ascending, to what is rendered. Pure: pass the `previous` result
 * to get the same objects back for everything that did not change.
 */
export const toChatFeed = (messages: AiChatMessage[], context: FeedContext = {}, previous?: ChatFeed): ChatFeed => {
  const emit = emitterFor<ChatItem>([
    ...(previous?.items ?? []).flatMap<ChatItem>((item) => (item.kind === 'rollup' ? [item, ...item.entries] : [item])),
    ...(previous?.pinned ?? []),
  ])
  // Steps are reused wherever they were: still to be attached to a message, or behind one. A row
  // is rebuilt when a step behind it is, so steps have to keep their identity for rows to.
  const emitStep = emitterFor<WorkEntry>([
    ...(previous?.work ?? []),
    ...(previous?.items ?? []).flatMap((item) =>
      item.kind === 'assistant'
        ? item.trace
        : item.kind === 'rollup'
          ? [...item.entries.flatMap((entry) => entry.trace), ...item.trailingTrace]
          : [],
    ),
  ])
  const creationState = creationStates(messages)
  const createdTitles = new Map(messages.flatMap((message) => (message.type === 'changes' ? message.createdGadgets ?? [] : []).map(({ gadgetId, title }) => [gadgetId, title] as const)))
  const waitingFetches = messages
    .flatMap((message) => (message.type === 'webFetchRequest' && message.state === 'pending' ? [message.requestId] : []))
  // On the last of several waiting, the others, so all can be approved at once.
  const othersWaiting = (requestId: string) =>
    waitingFetches.length > 1 && waitingFetches.at(-1) === requestId ? waitingFetches.slice(0, -1) : undefined
  const { viewerId, compactedTo, awaited = false } = context
  // In Auto the chat applies what it queues as its turn goes, and ends. What still waits once the
  // turn is over was left for a person, as all of it is behind one action that needs approval.
  const automatic = context.automatic === true && context.agentActive === true
  const actor = ({ id, name }: AiChatAuthorInfo) => (id === viewerId ? 'You' : name)

  const items: ChatItem[] = []
  // Tracks raw work bounds, turn id, and source deps per AssistantItem key so whole-turn rollups
  // stay within a single closeTurn() boundary and reuse unchanged rows on rebuild.
  const workBoundsByKey = new Map<string, { first: number; last: number }>()
  const turnByKey = new Map<string, string>()
  const assistantSourceByKey = new Map<string, { message: AiChatMessage; began: number | undefined }>()
  let pinned: ArtefactItem[] = []
  // Approvals someone has decided, until the turn reaches the moment they were decided at. Each waits
  // among `pinned`, where it was as it waited, meanwhile.
  let decided: { item: ActionItem; at: number }[] = []
  // What people did to the changes since the turn's last row; shown after `pinned` unless more follows.
  let acts: DividerItem[] = []
  // The steps since the last message. They are never rows: the next message leaves them behind.
  let work: ToolEntry[] = []
  let workFirstSeq: number | undefined
  let workLastSeq: number | undefined
  const markWorkSeq = (seq: number) => {
    if (workFirstSeq === undefined) workFirstSeq = seq
    workLastSeq = seq
  }
  // When a person last sent something, or the agent last said something: where its next reply's work began.
  let workBegan: number | undefined

  /**
   * Puts the approvals decided before `time` into the conversation. Each lands after everything
   * that was already there when it was decided, which is where it was on screen as it waited, and
   * before whatever came next: it is never moved back up among the messages above it. One that
   * nothing has followed yet stays among `pinned`, in its place, rather than moving up out of it.
   */
  const settle = (time: number) => {
    // A message stamped at the very moment of a decision followed from it.
    if (decided.every(({ at }) => at > time)) return
    const due = new Set(decided.filter(({ at }) => at <= time).map(({ item }) => item))
    items.push(...due)
    pinned = pinned.filter((item) => !due.has(item as ActionItem))
    decided = decided.filter(({ item }) => !due.has(item))
  }
  // A message that steers a turn is the same row before and after the agent reads it, so that
  // being read changes how it looks and nothing else. Its key can therefore not come from its
  // sequence, which it only has once read: it is the turn it steers and its place among that
  // turn's steers.
  let turn = 'start'
  let steers = 0
  const steerKey = () => `steer:${turn}:${steers++}`

  /** Ends the turn before the message, numbered `opener`, that starts the next. */
  const closeTurn = (opener: number) => {
    // What was decided after the turn had nothing more to say goes with it, in its place.
    decided = []
    items.push(...pinned, ...acts)
    pinned = []
    acts = []
    work = []
    workFirstSeq = undefined
    workLastSeq = undefined
    turn = String(opener)
    steers = 0
  }
  /** The turn goes on, so what people did before this point stays where it happened. */
  const carryOn = () => {
    items.push(...acts)
    acts = []
  }
  const act = (message: AiChatMessage, marks: DividerItem['marks'], label: string) => {
    acts.push(emit<DividerItem>(`act:${message.sequence}`, [message, label], () => ({ kind: 'divider', id: message.sequence, marks, label })))
  }
  // The context is cut some way back from where `/compact` was typed, to leave the agent a working
  // tail. Saying so there would put the answer to the command above the command, so a compaction
  // that was asked for is announced under its request: the first `/compact` from the cut on, since
  // a later request can only make a later cut.
  const compactRequest = compactedTo === undefined ? undefined : messages.find((message) =>
    message.sequence >= compactedTo && message.type === 'slashCommand' &&
    message.request.id.builtin === true && message.request.id.commandId === 'compact')?.sequence
  // Announced under its request, a compaction left what was said between the cut and there in
  // full: the messages shown from the cut on, less the command itself, where the cut is loaded.
  const compacted = (id: number, underRequest = false) => {
    const kept = !underRequest ? 0
      : compactedTo !== undefined && messages[0].sequence <= compactedTo
        ? items.filter((item) => (item.kind === 'user' || item.kind === 'assistant') && item.id >= compactedTo && item.id !== id).length
        : undefined
    items.push(emit<DividerItem>(`divider:${compactedTo}`, [id, kept], () => ({ kind: 'divider', id, marks: 'compaction', label: 'Context compacted', compactedTo, kept })))
  }
  const notice = (message: AiChatMessage, kind: NoticeItem['notice'], text: string, detail?: string) => {
    items.push(emit<NoticeItem>(`notice:${message.sequence}`, [message, text], () => ({
      kind: 'notice',
      id: message.sequence,
      notice: kind,
      text,
      detail,
    })))
  }

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    const id = message.sequence
    // Only what goes on with the turn follows a decision: not keeping or discarding the changes,
    // said after the turn's cards (`acts`), nor the next turn, which takes them all with it.
    if (!isAct(message) && !opensTurn(message, messages[index - 1])) settle(message.timestamp.getTime())

    // A compaction that ran on its own has nothing to be announced at but the cut, once the
    // messages before it are loaded.
    if (compactedTo !== undefined && compactRequest === undefined && id >= compactedTo && index > 0 && messages[index - 1].sequence < compactedTo) {
      compacted(id)
    }

    switch (message.type) {
      // For the model alone; the full Workshop shows nothing for them either. That an action was
      // denied is told to the agent (`actionDenied`), and its own card says so to the reader.
      case 'catalogChange':
      case 'agentNudge':
      case 'actionDenied':
        break

      case 'slashCommand': {
        closeTurn(id)
        workBegan = message.timestamp.getTime()
        const next = messages[index + 1]
        const generated = next?.type === 'message' && next.generatedBySlashCommandSequence === id ? next : undefined
        if (generated) index++
        const item = emit<UserItem>(`user:${id}`, [message, generated, viewerId], () => commandItem(message, generated, viewerId))
        if (item.parts.length) items.push(item)
        if (id === compactRequest) compacted(id, true)
        break
      }

      case 'message': {
        if (message.author.type !== 'agent') {
          // A steer joins the answer it was sent into; any other prompt starts the next turn.
          if (message.steered) carryOn()
          else {
            closeTurn(id)
            workBegan = message.timestamp.getTime()
          }
          if (message.message || message.attachments?.length) {
            const key = message.steered ? steerKey() : `user:${id}`
            items.push(emit<UserItem>(key, [message, viewerId], () => userItem(message, viewerId)))
          }
          break
        }

        const calls = message.toolCalls ?? []
        const text = message.message.trim() ? message.message : undefined
        // A step that only thought leaves nothing to show.
        if (!text && calls.length === 0) break
        carryOn()

        const thought = message.reasoning?.trim() ? message.reasoning : undefined
        if (text) {
          // What led to the message goes with it, for whoever asks, and the next lot starts over.
          const trace: TraceEntry[] = thought
            ? [
                ...work,
                emitStep<ThinkingEntry>(`thinking:${id}`, [thought], () => {
                  const label = extractThoughtSummary(thought) ?? undefined
                  return label ? { type: 'thinking', text: thought, label } : { type: 'thinking', text: thought }
                }),
              ]
            : work
          const began = workBegan
          let traceSpan: ChatActivitySpan | undefined
          if (workFirstSeq !== undefined && workLastSeq !== undefined) {
            workBoundsByKey.set(`assistant:${id}`, { first: workFirstSeq, last: workLastSeq })
            if (work.length >= 2 || (work.length >= 1 && trace.length >= 2)) {
              traceSpan = { kind: 'phase', firstSequence: workFirstSeq, lastSequence: workLastSeq }
            }
          }
          turnByKey.set(`assistant:${id}`, turn)
          assistantSourceByKey.set(`assistant:${id}`, { message, began })
          const traceTitle = traceSpan ? context.activityTitles?.get(activityTitleKey(traceSpan)) : undefined
          items.push(emit<AssistantItem>(`assistant:${id}`, [message, began, traceSpan?.firstSequence, traceSpan?.lastSequence, traceTitle, ...trace], () => ({
            kind: 'assistant',
            id,
            text,
            parts: answerParts(text),
            sender: message.author.name,
            sentAt: message.timestamp,
            workedFor: began === undefined ? undefined : Math.max(0, message.timestamp.getTime() - began),
            trace,
            ...(traceSpan ? { traceSpan } : {}),
            ...(traceTitle ? { traceTitle } : {}),
          })))
          workBegan = message.timestamp.getTime()
          work = []
          workFirstSeq = undefined
          workLastSeq = undefined
        }
        // The thinking behind a step that said nothing is kept with the first thing it did.
        let reasoning = text ? undefined : thought

        for (const call of calls) {
          const created = creationOf(call, (gadget) => creationState(gadget, id))
          if (!created) {
            const before = reasoning
            work.push(emitStep<CallEntry>(call.toolCallId, [call, before], () => callEntry(call, before)))
            markWorkSeq(id)
            reasoning = undefined
            continue
          }
          const format = context.outputFormats?.get(call.toolCallId)
          pinned.push(emit<OutputItem>(`output:${call.toolCallId}`, [call, created.draft, format], () => ({
            kind: 'output',
            id,
            ...created,
            format,
          })))
        }
        break
      }

      case 'action': {
        carryOn()
        const log = message.actionLog
        if (!log) notice(message, 'unknown', 'An action whose details are not available')
        else if (log.type === 'observation') {
          work.push(emitStep<ObservationEntry>(`observation:${id}`, [message], () => observationEntry(log)))
          markWorkSeq(id)
        }
        else if (log.type === 'bindHook') {
          pinned.push(emit<HookItem>(`hook:${id}`, [message], () => ({
            kind: 'hook',
            id,
            hookId: log.hookId,
            title: log.description.title,
            description: log.description.description,
            resource: resourceOf(log),
            enabled: log.enabled,
          })))
        } else {
          const item = emit<ActionItem>(`action:${id}`, [message, automatic, awaited, turn], (was) => {
            const made = actionItem(id, log, automatic, awaited, turn)
            return { ...made, inline: made.inline || made.goesAhead || was?.inline === true }
          })
          // One the agent waits on, and a creation, waits under the answer; once decided it is
          // history, and stays where it was decided (`settle`). Any other is where it was made from
          // the start, so that being kept or applied moves nothing (`inline`). A record from before
          // decisions were timed counts as decided at once.
          if (item.inline) items.push(item)
          else if (item.state === 'pending') pinned.push(item)
          else {
            pinned.push(item)
            decided.push({ item, at: log.appliedAt?.getTime() ?? 0 })
          }
        }
        break
      }

      case 'connectionRequest': {
        carryOn()
        const item = emit<ConnectionItem>(`connection:${id}`, [message], () => connectionItem(message))
        if (item.state === 'pending') pinned.push(item)
        else items.push(item)
        break
      }

      case 'webFetchRequest': {
        carryOn()
        const others = othersWaiting(message.requestId)
        const item = emit<WebFetchItem>(`webFetch:${id}`, [message, others?.join(' ')], () => webFetchItem(message, others))
        if (item.state === 'pending') pinned.push(item)
        else items.push(item)
        break
      }

      case 'changes':
        // The agent's own edits are part of its work; the migration's bookkeeping is nobody's action.
        if (message.author.type === 'user' && !message.conversionBoundary) {
          const text = changesText(message, actor(message.author))
          if (text) act(message, 'changes', text)
        }
        break

      case 'merge':
        // Nothing is kept until someone keeps it, so each keep is marked, as a discard is.
        act(message, 'merge', keptText(message, actor(message.author), createdTitles))
        break

      case 'revert':
        act(message, 'revert', `${actor(message.author)} discarded changes`)
        break

      case 'useGadget': {
        // A step of the agent's work like any other. Logged once per use; a run of them says no
        // more than one.
        carryOn()
        const last = work.at(-1)
        if (last?.type !== 'call' || last.icon !== 'plug') {
          work.push(emitStep<CallEntry>(`gadget:${id}`, [], () => ({ type: 'call', icon: 'plug', label: 'Used the gadget', sections: [] })))
          markWorkSeq(id)
        }
        break
      }

      case 'agentCallback': {
        // A call delivered to the agent prompts it, as a message would: those delivered at once
        // start one turn. In a run it is what the run is asked to do, and is said as a row. In any
        // other chat it comes from what the chat's agent handed its `self` to, such as the agents
        // it started: it is the first step of the turn it starts.
        if (messages[index - 1]?.type !== 'agentCallback') {
          closeTurn(id)
          workBegan = message.timestamp.getTime()
        }
        const { methodName, bindingName, argsSummary } = message
        if (context.isRun) {
          notice(message, 'callback', `${methodName}()${bindingName ? ` with env.${bindingName}` : ''}`, argsSummary || undefined)
          break
        }
        work.push(emitStep<CallEntry>(`callback:${id}`, [message], () => ({
          type: 'call',
          icon: 'terminal',
          label: `Received ${methodName}()`,
          sections: argsSummary ? [{ label: 'Arguments', text: argsSummary }] : [],
        })))
        markWorkSeq(id)
        break
      }

      case 'error': {
        if (message.code === 'stopped' || message.message === STOPPED_ERROR) break
        carryOn()
        const usageLimit = message.code === 'usage_limit'
        // Nothing frees a workspace's storage, so a turn it refused for being full would be refused again.
        const way = usageLimit ? 'continue' : message.code === 'storage_full' ? 'elsewhere' : 'retry'
        const recovery = index === messages.length - 1 && !context.agentActive ? way : undefined
        items.push(emit<ErrorItem>(`error:${id}`, [message, recovery], () => ({ kind: 'error', id, text: message.message, usageLimit, recovery })))
        break
      }

      default:
        // A kind newer than this build.
        carryOn()
        notice(message, 'unknown', 'A message this version can’t show')
    }
  }

  // Roll up settled turns BEFORE appending queued steers so a queued steer does not mask an
  // active turn's trailing position.
  const activeTurn = context.agentActive === true ? turn : undefined
  const rolledItems = rollUpSettledTurns(items, workBoundsByKey, turnByKey, assistantSourceByKey, emit, context, activeTurn)

  // Last in the conversation, where their messages will be once the agent has read them.
  const after = messages.at(-1)?.sequence ?? 0
  for (const { text, from, unread, focus } of context.steers ?? []) {
    // By what the focus says, as the metadata that carries it is new each time it is said.
    rolledItems.push(emit<UserItem>(steerKey(), [text, from, unread, focus?.gadgetId, focus?.title, focus?.spot?.anchor, focus?.spot?.label, focus?.spot?.context], () => ({
      kind: 'user',
      id: after,
      text,
      parts: [{ type: 'text', text }],
      attachments: [],
      ...(focus && { focus }),
      from,
      unread: unread || undefined,
    })))
  }
  // What waits from before the loaded messages is under the conversation, first. An action's
  // message is not known until it loads, so it is placed as the steers are: at the end.
  const earlier: ArtefactItem[] = []
  for (const log of context.waitingBefore ?? []) {
    if (log.type === 'action') earlier.push(emit<ActionItem>(`waiting:action:${log.id}`, [log, after, automatic, awaited], () => actionItem(after, log, automatic, awaited, 'start')))
  }
  const tail = [...earlier, ...pinned, ...acts]
  const liveWorkSpan: ChatActivitySpan | undefined =
    work.length > 0 && workFirstSeq !== undefined && workLastSeq !== undefined
      ? { kind: 'live', firstSequence: workFirstSeq, lastSequence: workLastSeq }
      : undefined
  const sameLiveSpan =
    previous?.liveWorkSpan?.firstSequence === liveWorkSpan?.firstSequence &&
    previous?.liveWorkSpan?.lastSequence === liveWorkSpan?.lastSequence
  return {
    items: sameItems(previous?.items, rolledItems) ? previous!.items : rolledItems,
    work: sameItems(previous?.work, work) ? previous!.work : work,
    pinned: sameItems(previous?.pinned, tail) ? previous!.pinned : tail,
    ...(liveWorkSpan ? { liveWorkSpan: sameLiveSpan ? previous!.liveWorkSpan : liveWorkSpan } : {}),
  }
}

const ROLLUP_MIN_WORK_PHASES = 3

const countTraceErrors = (trace: readonly TraceEntry[]) =>
  trace.filter((entry) => entry.type === 'call' && entry.error).length

const hasInteractiveView = (item: AssistantItem) =>
  item.parts.some((part) => part.type === 'view')

const rollUpSettledTurns = (
  items: ChatItem[],
  workBoundsByKey: ReadonlyMap<string, { first: number; last: number }>,
  turnByKey: ReadonlyMap<string, string>,
  assistantSourceByKey: ReadonlyMap<string, { message: AiChatMessage; began: number | undefined }>,
  emit: Emit<ChatItem>,
  context: FeedContext,
  activeTurn: string | undefined,
): ChatItem[] => {
  const out: ChatItem[] = []
  let i = 0
  while (i < items.length) {
    if (items[i].kind !== 'assistant') {
      out.push(items[i])
      i++
      continue
    }
    const segment: AssistantItem[] = []
    const segmentTurn = turnByKey.get(items[i].key)
    let end = i
    while (end < items.length) {
      const cur = items[end]
      if (cur.kind !== 'assistant' || turnByKey.get(cur.key) !== segmentTurn) break
      segment.push(cur)
      end++
      // An interactive live view bubble stays top-level so it is never unmounted behind a rollup.
      if (hasInteractiveView(cur)) break
    }
    // Never roll up any segment belonging to the currently active turn (even if split by a live view).
    const touchesLiveEnd = context.agentActive === true && (end === items.length || (activeTurn !== undefined && segmentTurn === activeTurn))
    const workPhases = segment.filter((item) => workBoundsByKey.has(item.key)).length
    if (touchesLiveEnd || segment.length < 2 || workPhases < ROLLUP_MIN_WORK_PHASES) {
      out.push(...segment)
      i = end
      continue
    }

    const entries = segment.slice(0, -1)
    const final = segment[segment.length - 1]
    let firstSequence = Infinity
    let lastSequence = -Infinity
    for (const item of segment) {
      const bounds = workBoundsByKey.get(item.key)
      if (!bounds) continue
      if (bounds.first < firstSequence) firstSequence = bounds.first
      if (bounds.last > lastSequence) lastSequence = bounds.last
    }
    if (!Number.isFinite(firstSequence) || !Number.isFinite(lastSequence)) {
      out.push(...segment)
      i = end
      continue
    }

    const rollupSpan: ChatActivitySpan = { kind: 'rollup', firstSequence, lastSequence }
    const title = context.activityTitles?.get(activityTitleKey(rollupSpan))
    const trailingTrace = final.trace
    const stepCount = entries.reduce((sum, entry) => sum + entry.trace.length, 0) + trailingTrace.length
    const errorCount = entries.reduce((sum, entry) => sum + countTraceErrors(entry.trace), 0) + countTraceErrors(trailingTrace)
    const rollupKey = `rollup:${entries[0].id}`
    out.push(emit<TurnRollupItem>(
      rollupKey,
      [final.key, firstSequence, lastSequence, title, stepCount, errorCount, final.traceSpan?.firstSequence, final.traceSpan?.lastSequence, final.traceTitle, ...entries, ...trailingTrace],
      () => ({
        kind: 'rollup',
        id: entries[0].id,
        finalKey: final.key,
        entries,
        trailingTrace,
        ...(final.traceSpan ? { trailingTraceSpan: final.traceSpan } : {}),
        ...(final.traceTitle ? { trailingTraceTitle: final.traceTitle } : {}),
        stepCount,
        errorCount,
        rollupSpan,
        ...(title ? { title } : {}),
      }),
    ))
    const finalSource = assistantSourceByKey.get(final.key)
    out.push(trailingTrace.length > 0 && finalSource
      ? emit<AssistantItem>(
          final.key,
          [finalSource.message, finalSource.began, 'rolled-final'],
          () => ({
            kind: 'assistant',
            id: final.id,
            text: final.text,
            parts: final.parts,
            sender: final.sender,
            sentAt: final.sentAt,
            workedFor: final.workedFor,
            trace: [],
          }),
        )
      : final)
    i = end
  }
  return out
}
