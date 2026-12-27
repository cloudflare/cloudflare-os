import type { ActionLogEntry, AiChatMessage } from '@gadgets/workshop-shared/api'

/**
 * Where a pending request was asked for, as far as the client can tell.
 *
 * `elsewhere` means another chat, a hook firing, or gadget code running outside any conversation.
 * Which of the three cannot be told apart here — `ActionLogEntry` carries no caller — so the tray
 * says only that it came from elsewhere in the workspace.
 *
 * `unknown` is the honest answer while the open chat's earlier history is still unloaded: a
 * compacted conversation starts at the tail, so a request of its own can be out of sight, and
 * calling that "elsewhere" would be a claim the client cannot make yet.
 */
export type RequestOrigin = 'open-chat' | 'elsewhere' | 'unknown'

/**
 * A pending request the tray can act on: an action still awaiting a decision, on a real
 * connection.
 *
 * Observations and hook bindings are not decisions (an observation is recorded already approved),
 * and a built-in agent tool's entry reaches the client with no `gatekeeperId` at all, so neither
 * can appear here.
 */
export type PendingChange = ActionLogEntry & {
  type: 'action'
  gatekeeperId: NonNullable<ActionLogEntry['gatekeeperId']>
  origin: RequestOrigin
}

/**
 * The pending requests one connection is holding.
 *
 * A gatekeeper is created per (account, resource), so the connection *is* the resource the user
 * recognises — which also makes the group and the auto-approval rule the same scope.
 */
export interface PendingChangeGroup {
  gatekeeperId: number
  /** The resource's name, as the entries report it. */
  title: string
  /**
   * The group's requests, oldest first. Action ids count up, so this is submission order, which
   * is the order they must be applied in: each was simulated against the ones before it.
   */
  entries: PendingChange[]
  /**
   * True when a request in the group creates the resource itself. A creation needs an account
   * chosen for it, so it is decided on its own rather than in a bulk apply, and rejecting it
   * cascades to everything queued behind it.
   */
  hasCreation: boolean
}

/** A connection whose entries carry no usable title. */
const UNTITLED_RESOURCE = 'Unavailable connection'

/**
 * The ids of the requests the open chat has a message for.
 *
 * A chat's `action` messages are the only client-side record of which conversation a request came
 * from, since `ActionLogEntry` carries no caller. A chat may carry more than one message for the
 * same id after a reconnect replays the gap, which a set absorbs.
 */
export function chatRequestIds(messages: readonly AiChatMessage[]): Set<number> {
  const ids = new Set<number>()
  for (const message of messages) {
    if (message.type === 'action') ids.add(message.actionId)
  }
  return ids
}

/**
 * Groups the workspace's pending requests by the connection they target, this conversation's
 * connections first and each band's oldest group first.
 *
 * Workspace-scoped rather than chat-scoped: a hook firing, a scheduled task, or another chat
 * queues requests that are just as much waiting on a decision, and a tray that showed only this
 * conversation's left them with no surface but the Activity pane. `openChatIds` marks the ones
 * this conversation asked for, so an unfamiliar request is labelled rather than unexplained.
 *
 * `historyComplete` says whether `openChatIds` can be trusted to be the whole of this
 * conversation: a compacted chat loads only the tail, so until the earlier pages are in, a
 * request it has no message for may still be its own. Those are left `unknown` rather than
 * labelled and sorted down on a guess.
 *
 * Grouping by `gatekeeperId` rather than `resourceUrl`, which is absent until a creation applies.
 */
export function pendingChangeGroups(
  pending: readonly ActionLogEntry[],
  openChatIds: ReadonlySet<number>,
  historyComplete: boolean,
): PendingChangeGroup[] {
  const groups = new Map<number, PendingChangeGroup>()
  // `pending` arrives oldest first; ids count up, so this is also the order a bulk apply takes.
  for (const log of [...pending].toSorted((a, b) => a.id - b.id)) {
    if (log.type !== 'action' || log.state !== 'pending') continue
    const { gatekeeperId } = log
    if (gatekeeperId === undefined) continue
    const origin: RequestOrigin = openChatIds.has(log.id) ? 'open-chat'
      : historyComplete ? 'elsewhere'
        : 'unknown'
    const entry: PendingChange = { ...log, gatekeeperId, origin }

    const group = groups.get(gatekeeperId)
    if (group) {
      group.entries.push(entry)
      group.hasCreation ||= entry.creation === true
      // An earlier entry may predate the resource having a name of its own.
      if (group.title === UNTITLED_RESOURCE && entry.resourceTitle) group.title = entry.resourceTitle
    } else {
      groups.set(gatekeeperId, {
        gatekeeperId,
        title: entry.resourceTitle || UNTITLED_RESOURCE,
        entries: [entry],
        hasCreation: entry.creation === true,
      })
    }
  }

  // What this conversation asked for sits at the top, and what it did not keeps its place below:
  // the queue is the workspace's either way, so nothing is hidden from whoever is here to answer
  // it, but a request the user recognises is the first thing they meet.
  //
  // Only the groups move. A group's entries stay in id order, which is the order a bulk apply
  // takes and what "waiting on the request above it" points at. Insertion order within each band
  // is each group's oldest entry, since the entries were sorted by id.
  const asked: PendingChangeGroup[] = []
  const elsewhere: PendingChangeGroup[] = []
  for (const group of groups.values()) {
    if (isFromElsewhere(group)) elsewhere.push(group)
    else asked.push(group)
  }
  return [...asked, ...elsewhere]
}

/**
 * The connections among `pending`'s whose resource is unsaved, each with its creation, which is
 * still pending (ActionLogEntry.creation). Approving the creation saves the resource; it is
 * offered once the creation is accepted (ActionLogEntry.accepted), and until then is the chat's
 * to accept.
 */
export function unsavedConnections(pending: readonly ActionLogEntry[]): Map<number, ActionLogEntry> {
  return new Map(pending.flatMap(log =>
    log.type === 'action' && log.creation && log.gatekeeperId !== undefined
      ? [[log.gatekeeperId, log] as const] : []))
}

/**
 * Whether `log`, pending, was accepted on a resource that is still unsaved
 * (ActionLogEntry.accepted), among `unsaved` (see unsavedConnections): it has left its chat, and
 * waits for the resource to be saved, not for a decision.
 */
export function awaitsSave(log: ActionLogEntry, unsaved: ReadonlyMap<number, unknown>): boolean {
  return log.type === 'action' && log.accepted !== undefined &&
    log.gatekeeperId !== undefined && unsaved.has(log.gatekeeperId)
}

/**
 * The chat whose accept takes `log`: the chat it was made from, unless it was accepted on a
 * resource while that was unsaved (ActionLogEntry.accepted), which moved it to staging.
 */
export function branchChatId(log: ActionLogEntry): number | undefined {
  return log.type === 'action' && log.accepted !== undefined ? undefined : log.chatId
}

/**
 * The pending requests a tray shows, where accepting a chat applies its own requests and, ahead
 * of them, those no chat made on the same connections.
 *
 * In a chat (`chatId`), its own requests and the unchatted ones on a connection it has a request
 * on, since accepting it applies those too. Outside any chat, only the unchatted ones, which no
 * chat's accept covers. Never one accepted already on an unsaved resource (see awaitsSave).
 */
export function chatBranchPending(
  all: readonly ActionLogEntry[],
  chatId: number | null,
): ActionLogEntry[] {
  const unsaved = unsavedConnections(all)
  const pending = all.filter(log => !awaitsSave(log, unsaved))
  const connections = new Set(pending.flatMap(log =>
    chatId !== null && branchChatId(log) === chatId && log.gatekeeperId !== undefined
      ? [log.gatekeeperId] : []))
  return pending.filter(log => branchChatId(log) === undefined
    ? chatId === null || (log.gatekeeperId !== undefined && connections.has(log.gatekeeperId))
    : branchChatId(log) === chatId)
}

/**
 * Whether `log` is an action its gatekeeper's author did not judge safe to apply without a person
 * looking (ActionDescription.autoApprovable), so the UI singles it out in every chat mode. A
 * creation is not one: it waits to be saved, not reviewed.
 */
export function needsReview(log: ActionLogEntry): boolean {
  return log.type === 'action' && !log.creation && log.description.autoApprovable !== true
}

/**
 * Whether the UI offers to approve `log` on its own: one the agent waits on (`awaitDecision`)
 * cannot wait for its chat's accept, and one no chat made is covered by no chat's accept. A chat's
 * other requests apply only when its changes are accepted. Never a change to a resource among
 * `unsaved` (see unsavedConnections), which can apply only once the resource is saved, nor one
 * that failed in a way no retry can fix (ActionLogEntry.applyError).
 */
export function canApproveAlone(
  log: ActionLogEntry,
  unsaved: ReadonlyMap<number, unknown>,
): boolean {
  if (log.type !== 'action') return branchChatId(log) === undefined
  if (!log.creation && log.gatekeeperId !== undefined && unsaved.has(log.gatekeeperId)) return false
  if (log.applyError?.retryable === false) return false
  return log.description.awaitDecision === true || branchChatId(log) === undefined
}

/**
 * The request whose approval retries `log`, which failed to apply, or undefined where its chat's
 * accept does. Its own, where it can be approved alone. Otherwise the request after it on its
 * connection that its chat's agent waits on (`awaitDecision`), if any: approving that applies what
 * is ahead of it there, and the chat cannot be accepted until it is decided.
 */
export function retryTarget(
  log: ActionLogEntry,
  pending: readonly ActionLogEntry[],
): ActionLogEntry | undefined {
  const chatId = branchChatId(log)
  if (chatId === undefined || (log.type === 'action' && log.description.awaitDecision)) return log
  return pending.find((other) => other.type === 'action' && other.id > log.id &&
    other.gatekeeperId === log.gatekeeperId &&
    other.description.awaitDecision === true && branchChatId(other) === chatId)
}

/**
 * Whether every request in `group` is known to have been asked for somewhere else.
 *
 * One request whose origin is merely unknown is enough to withhold the label: the group may yet
 * turn out to be this conversation's own once its earlier history loads.
 */
export function isFromElsewhere(group: PendingChangeGroup): boolean {
  return group.entries.every(entry => entry.origin === 'elsewhere')
}

/**
 * What an accept of the requests `shown` passes as its bound (MergeChangesOptions.through): the
 * highest ID among them, or -1 when none were shown, so that it applies nothing that arrived
 * after the user looked.
 */
export function acceptThrough(shown: readonly ActionLogEntry[]): number {
  return shown.reduce((highest, log) => Math.max(highest, log.id), -1)
}

/**
 * Said after a failed request's error when its provider may have applied it anyway
 * (ActionLogEntry.applyError.outcomeUnknown): it is never retried, so denying it is what is left,
 * and that is a call to make only once the user has looked.
 */
export const OUTCOME_UNKNOWN_COPY =
  'It may have been applied anyway. Check the resource before you deny it.'

/** Every pending request across `groups`, in the order a bulk resolve would take them. */
export function pendingChangeEntries(groups: readonly PendingChangeGroup[]): PendingChange[] {
  return groups.flatMap(group => group.entries).toSorted((a, b) => a.id - b.id)
}

/**
 * How a group describes its size.
 *
 * Counts requests, not edits: one request can bundle many (a Slides batch describes itself as
 * "Makes N changes, all or none of which are applied"), so a count of edits would promise a
 * precision the tray does not have.
 */
export function describeGroupSize(group: PendingChangeGroup): string {
  const count = group.entries.length
  return count === 1 ? '1 request' : `${count} requests`
}

/**
 * How many of `groups` another chat, a hook or a scheduled task accounts for, for the tray's own
 * summary. Zero is the ordinary case: the conversation queued everything it is waiting on. A
 * request whose origin is not yet known is not counted — the summary states a fact or nothing.
 */
export function countFromElsewhere(groups: readonly PendingChangeGroup[]): number {
  return pendingChangeEntries(groups).filter(entry => entry.origin === 'elsewhere').length
}
