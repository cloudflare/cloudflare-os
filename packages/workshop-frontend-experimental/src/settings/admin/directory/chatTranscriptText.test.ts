import { describe, expect, it } from 'vitest'
import type { AiChatMessage } from '@gadgets/workshop-shared/api'
import { earlierPageFrom, transcriptLines } from './chatTranscriptText'

const at = new Date('2026-12-18T09:00:00Z')
const rita = { type: 'user', id: 'rita@example.com', name: 'Rita' } as const
const agent = { type: 'agent', id: 'claude', name: 'Claude' } as const
const entry = (sequence: number, body: object) => ({ chatId: 4, sequence, timestamp: at, author: agent, ...body }) as AiChatMessage

describe('transcriptLines', () => {
  it('reads what each person and agent wrote, in order, with what else a message held', () => {
    expect(transcriptLines([
      entry(1, { type: 'message', author: rita, message: 'Connect the Q3 sheet.', attachments: [{}] }),
      entry(2, { type: 'message', message: 'Done.', toolCalls: [{}, {}], reasoning: 'The sheet is…' }),
    ])).toEqual([
      { kind: 'words', sequence: 1, author: 'Rita', agent: false, at, text: 'Connect the Q3 sheet.', also: ['1 attachment'] },
      { kind: 'words', sequence: 2, author: 'Claude', agent: true, at, text: 'Done.', also: ['2 tool calls', 'reasoning'] },
    ])
  })

  it('keeps a message with no words that held something, and drops one that held nothing', () => {
    expect(transcriptLines([
      entry(1, { type: 'message', message: '', toolCalls: [{}] }),
      entry(2, { type: 'message', message: '  ' }),
    ])).toEqual([{ kind: 'words', sequence: 1, author: 'Claude', agent: true, at, text: '', also: ['1 tool call'] }])
  })

  it('says what happened in place of an entry that is nobody’s words, and nothing for what a chat hides', () => {
    expect(transcriptLines([
      entry(1, { type: 'changes' }), entry(2, { type: 'catalogChange' }), entry(3, { type: 'merge' }), entry(4, { type: 'agentNudge' }),
      entry(5, { type: 'error' }),
    ]).map((line) => [line.sequence, line.text])).toEqual([[1, 'The code changed'], [3, 'Changes were kept'], [5, 'The agent’s turn ended with an error']])
  })

  it('names an entry of a kind it does not know rather than leave it out', () => {
    expect(transcriptLines([entry(1, { type: 'toString' }), entry(2, { type: 'somethingNew' })]).map(({ text }) => text))
      .toEqual(['An entry of kind “toString”', 'An entry of kind “somethingNew”'])
  })
})

describe('what a transcript says of an action and of a stop', () => {
  const said = (body: object) => transcriptLines([entry(1, body)]).map((line) => line.text)

  it('says an action as asked for until its record says it was applied, and as rejected where it was', () => {
    expect(said({ type: 'action', actionId: 7, actionLog: { state: 'pending' } })).toEqual(['The agent asked to do something through a connection'])
    // Approved, and waiting to be applied with the chat's changes.
    expect(said({ type: 'action', actionId: 7, actionLog: { state: 'approved' } })).toEqual(['The agent asked to do something through a connection'])
    expect(said({ type: 'action', actionId: 7, actionLog: { state: 'approved', appliedAt: at } })).toEqual(['The agent acted through a connection'])
    expect(said({ type: 'action', actionId: 7, actionLog: { state: 'rejected' } })).toEqual(['What the agent asked to do through a connection was rejected'])
    // Its record gone, nothing is known of how it went.
    expect(said({ type: 'action', actionId: 7 })).toEqual(['The agent asked to do something through a connection'])
  })

  it('says a turn someone stopped as stopped, not as one that ended with an error', () => {
    expect(said({ type: 'error', message: 'Stopped.', code: 'stopped' })).toEqual(['The agent’s turn was stopped'])
    expect(said({ type: 'error', message: 'The model did not answer.' })).toEqual(['The agent’s turn ended with an error'])
  })
})

describe('earlierPageFrom', () => {
  it('pages back from where the chat was compacted, as an admin’s read is paged', () => {
    expect(earlierPageFrom({ messages: [entry(7, { type: 'message', message: 'Later.' })], compacted: { to: 7, summary: 'Earlier…' } })).toBe(7)
  })

  it('has nothing before a page that reaches the chat’s start', () => {
    expect(earlierPageFrom({ messages: [entry(1, { type: 'message', message: 'First.' })] })).toBeUndefined()
  })

  it('does not take a member’s cursor for one', () => {
    expect(earlierPageFrom({ messages: [], nextBeforeSequence: 3 })).toBeUndefined()
  })
})
