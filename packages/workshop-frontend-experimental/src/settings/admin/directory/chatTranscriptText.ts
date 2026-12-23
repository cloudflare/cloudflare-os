import type { ActionLogEntry, AiChatHistoryPage, AiChatMessage } from '@gadgets/workshop-shared/api'

// What each entry of a chat that is nobody's words is, said in a line. Those a chat itself shows
// nothing for are left out here too. An action is said by how its record stands (`actionSaid`),
// and a command is its sender's words (`commandSaid`).
const EVENTS: Record<Exclude<AiChatMessage['type'], 'message' | 'action' | 'slashCommand'>, string | undefined> = {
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

// Who an entry of the action log was made by, as a sentence starts with it.
const MAKERS: Record<ActionLogEntry['from'], string> = { agent: 'The agent', gadget: 'A gadget', hook: 'An automation', user: 'Someone' }

// An entry of the action log as far as its record says what it was and how it went, without what
// it read or did. A read is made as it is recorded. An action's entry is in the chat from when
// it is asked for, so it is said as done only once it was applied. What is not known is not said.
const actionSaid = (log: ActionLogEntry | undefined) => {
  if (!log) return 'Something was asked of a connection'
  const who = Object.hasOwn(MAKERS, log.from) ? MAKERS[log.from] : 'Something'
  if (log.type === 'observation') {
    if (log.state === 'rejected') return `${who} was refused a read through a connection`
    return log.state === 'approved' ? `${who} read through a connection` : `${who} asked to read through a connection`
  }
  if (log.type !== 'action') return `${who} asked something of a connection`
  if (log.state === 'rejected') return `${who} was refused an action through a connection`
  return log.state === 'approved' && log.appliedAt !== undefined ? `${who} acted through a connection` : `${who} asked to act through a connection`
}

// A command as whoever sent it typed it: its name back where it was among their words, as the
// chat itself shows it (`commandItem` in `chat/chatItems.ts`). What it was made into for the
// agent is another entry, which is not their words and is left out (`transcriptLines`).
const commandSaid = ({ request, skillName }: Extract<AiChatMessage, { type: 'slashCommand' }>) => {
  const { id, args, commandPosition } = request
  const name = skillName ?? (id.builtin ? id.commandId : undefined)
  if (name === undefined) return args
  const at = Math.min(commandPosition ?? 0, args.length)
  const before = args.slice(0, at)
  const after = args.slice(at)
  // The command was cut out with one space beside it, which goes back where it now runs into a word.
  return `${before}${before && !/\s$/.test(before) ? ' ' : ''}/${name}${after && !/^\s/.test(after) ? ' ' : ''}${after}`
}

/** One line of a chat as an admin reads it: someone's words, or what happened in their place. */
export type TranscriptLine =
  | { kind: 'words'; sequence: number; author: string; by: AiChatMessage['author']['type']; at: Date; text: string; also: string[] }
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
      // What a command was made into for the agent is under its sender's name, and not their
      // words: the command is, whichever page it is on.
      if (message.generatedBySlashCommandSequence !== undefined) return []
      const also = [
        ...(message.toolCalls?.length ? [counted(message.toolCalls.length, 'tool call')] : []),
        ...(message.attachments?.length ? [counted(message.attachments.length, 'attachment')] : []),
        ...(message.reasoning ? ['reasoning'] : []),
      ]
      // A message with no words and nothing else is a turn's empty end.
      if (message.message.trim() === '' && also.length === 0) return []
      // Whose words they are, by what wrote them: a gadget's prompt starts a run, and is not the agent's reply to it.
      return [{ kind: 'words', sequence, author: message.author.name, by: message.author.type, at, text: message.message, also }]
    }
    if (message.type === 'action') return [{ kind: 'event', sequence, at, text: actionSaid(message.actionLog) }]
    if (message.type === 'slashCommand') {
      return [{ kind: 'words', sequence, author: message.author.name, by: message.author.type, at, text: commandSaid(message), also: [] }]
    }
    // What the move to git wrote into every chat it found, changed or not, is nobody's change:
    // a chat shows nothing for it either (`chat/chatItems.ts`).
    if (message.type === 'changes' && message.conversionBoundary) return []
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
