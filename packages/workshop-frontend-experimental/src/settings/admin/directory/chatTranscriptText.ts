import type { ActionLogEntry, AiChatHistoryPage, AiChatMessage } from '@gadgets/workshop-shared/api'

// What each entry of a chat that is nobody's words is, said in a line. Those a chat itself shows
// nothing for are left out here too. An action is said by how its record stands (`actionSaid`).
const EVENTS: Record<Exclude<AiChatMessage['type'], 'message' | 'action'>, string | undefined> = {
  slashCommand: 'A command was run',
  changes: 'The code changed',
  merge: 'Changes were kept',
  revert: 'Changes were reverted',
  useGadget: 'The agent used a gadget',
  catalogChange: undefined,
  error: 'The agent’s turn ended with an error',
  agentCallback: 'A call was delivered to the agent',
  agentNudge: undefined,
  actionDenied: 'An action was denied',
  connectionRequest: 'The agent asked for a connection',
  webFetchRequest: 'The agent asked to fetch a page',
}

// An action as far as its record says how it went: its entry is in the chat from when the agent
// asks, so it is said as done only once it was applied, and as asked for until then.
const actionSaid = (log: ActionLogEntry | undefined) => {
  if (log?.state === 'rejected') return 'What the agent asked to do through a connection was rejected'
  return log?.state === 'approved' && log.appliedAt !== undefined ? 'The agent acted through a connection' : 'The agent asked to do something through a connection'
}

/** One line of a chat as an admin reads it: someone's words, or what happened in their place. */
export type TranscriptLine =
  | { kind: 'words'; sequence: number; author: string; agent: boolean; at: Date; text: string; also: string[] }
  | { kind: 'event'; sequence: number; at: Date; text: string }

const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`

/**
 * A page of a chat's messages as lines to read, oldest first: what each person or agent wrote,
 * with what else the message held that is not drawn here (tool calls, attachments, reasoning), and
 * a line for each other entry a chat shows something for. An entry of a kind this does not know,
 * as a newer backend may send, is said by its kind rather than left out, so that a transcript
 * never reads as whole when it is not.
 */
export const transcriptLines = (messages: AiChatMessage[]): TranscriptLine[] =>
  messages.flatMap((message): TranscriptLine[] => {
    const { sequence, timestamp: at } = message
    if (message.type === 'message') {
      const also = [
        ...(message.toolCalls?.length ? [counted(message.toolCalls.length, 'tool call')] : []),
        ...(message.attachments?.length ? [counted(message.attachments.length, 'attachment')] : []),
        ...(message.reasoning ? ['reasoning'] : []),
      ]
      // A message with no words and nothing else is a turn's empty end.
      if (message.message.trim() === '' && also.length === 0) return []
      return [{ kind: 'words', sequence, author: message.author.name, agent: message.author.type !== 'user', at, text: message.message, also }]
    }
    if (message.type === 'action') return [{ kind: 'event', sequence, at, text: actionSaid(message.actionLog) }]
    // A turn someone stopped is not one that failed, which is how its entry is otherwise read.
    if (message.type === 'error' && message.code === 'stopped') return [{ kind: 'event', sequence, at, text: 'The agent’s turn was stopped' }]
    if (!Object.hasOwn(EVENTS, message.type)) return [{ kind: 'event', sequence, at, text: `An entry of kind “${String(message.type)}”` }]
    const text = EVENTS[message.type]
    return text === undefined ? [] : [{ kind: 'event', sequence, at, text }]
  })

/**
 * Where to read the page before `page` from, or nothing once it reaches the chat's start. An
 * admin's read of a chat (`AdminWorkspaceView.getChat()`) is paged by where its context was
 * compacted, so the way back is `compacted.to`: `nextBeforeSequence` is only for a member's reads
 * of a set length, and is never set here.
 */
export const earlierPageFrom = (page: AiChatHistoryPage): number | undefined => page.compacted?.to
