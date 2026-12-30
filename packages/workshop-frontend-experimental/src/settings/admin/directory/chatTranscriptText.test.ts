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
      { kind: 'words', sequence: 1, author: 'Rita', by: 'user', at, text: 'Connect the Q3 sheet.', also: ['1 attachment'] },
      { kind: 'words', sequence: 2, author: 'Claude', by: 'agent', at, text: 'Done.', also: ['2 tool calls', 'reasoning'] },
    ])
  })

  it('keeps a message with no words that held something, and drops one that held nothing', () => {
    expect(transcriptLines([
      entry(1, { type: 'message', message: '', toolCalls: [{}] }),
      entry(2, { type: 'message', message: '  ' }),
    ])).toEqual([{ kind: 'words', sequence: 1, author: 'Claude', by: 'agent', at, text: '', also: ['1 tool call'] }])
  })

  it('says what happened in place of an entry that is nobody’s words, and nothing for what a chat hides', () => {
    expect(transcriptLines([
      entry(1, { type: 'changes' }), entry(2, { type: 'catalogChange' }), entry(3, { type: 'merge' }), entry(4, { type: 'agentNudge' }),
      entry(5, { type: 'error' }),
    ]).map((line) => [line.sequence, line.text])).toEqual([[1, 'The code changed'], [3, 'Changes were kept'], [5, 'The agent’s turn ended with an error']])
  })

  it('says nothing for the row the move to git wrote into a chat, which changed no code', () => {
    expect(transcriptLines([
      entry(1, { type: 'changes', conversionBoundary: true }), entry(2, { type: 'changes' }),
    ]).map((line) => [line.sequence, line.text])).toEqual([[2, 'The code changed']])
  })

  it('names an entry of a kind it does not know rather than leave it out', () => {
    expect(transcriptLines([entry(1, { type: 'toString' }), entry(2, { type: 'somethingNew' })]).map(({ text }) => text))
      .toEqual(['An entry of kind “toString”', 'An entry of kind “somethingNew”'])
  })
})

describe('what a transcript says of an action and of a stop', () => {
  const said = (body: object) => transcriptLines([entry(1, body)]).map((line) => line.text)

  it('says an action as asked for until its record says it was applied, and as refused where it was', () => {
    const action = (log: object) => said({ type: 'action', actionId: 7, actionLog: { type: 'action', from: 'agent', ...log } })
    expect(action({ state: 'pending' })).toEqual(['The agent asked to act through a connection'])
    // Approved, and waiting to be applied with the chat's changes.
    expect(action({ state: 'approved' })).toEqual(['The agent asked to act through a connection'])
    expect(action({ state: 'approved', appliedAt: at })).toEqual(['The agent acted through a connection'])
    expect(action({ state: 'rejected' })).toEqual(['The agent was refused an action through a connection'])
  })

  it('says a read as made once it is recorded, and whose it was', () => {
    const read = (log: object) => said({ type: 'action', actionId: 7, actionLog: { type: 'observation', ...log } })
    // A read is recorded as approved, with nothing to apply.
    expect(read({ from: 'gadget', state: 'approved' })).toEqual(['A gadget read through a connection'])
    expect(read({ from: 'agent', state: 'approved' })).toEqual(['The agent read through a connection'])
    expect(read({ from: 'agent', state: 'pending' })).toEqual(['The agent asked to read through a connection'])
    expect(read({ from: 'hook', state: 'rejected' })).toEqual(['An automation was refused a read through a connection'])
  })

  it('says no more than it knows of an entry whose record is gone, or of a kind it does not know', () => {
    expect(said({ type: 'action', actionId: 7 })).toEqual(['Something was asked of a connection'])
    expect(said({ type: 'action', actionId: 7, actionLog: { type: 'bindHook', from: 'user', state: 'approved' } })).toEqual(['Someone asked something of a connection'])
  })

  it('says a turn someone stopped as stopped, not as one that ended with an error', () => {
    expect(said({ type: 'error', message: 'Stopped.', code: 'stopped' })).toEqual(['The agent’s turn was stopped'])
    expect(said({ type: 'error', message: 'The model did not answer.' })).toEqual(['The agent’s turn ended with an error'])
  })
})

describe('whose words a transcript says they are', () => {
  it('tells a gadget’s prompt, which starts a run, from the agent’s reply to it', () => {
    const gadget = { type: 'gadget', id: 'inbox', name: 'Inbox' } as const
    expect(transcriptLines([
      entry(1, { type: 'message', author: gadget, message: 'An email arrived from a customer.' }),
      entry(2, { type: 'message', message: 'I filed it under Billing.' }),
    ]).map((line) => line.kind === 'words' && [line.author, line.by])).toEqual([['Inbox', 'gadget'], ['Claude', 'agent']])
  })
})

describe('what a transcript says of a command', () => {
  const command = (request: object, more: object = {}) => entry(1, { type: 'slashCommand', author: rita, request, ...more })

  it('gives the command as its sender typed it, its name back where it was among their words', () => {
    expect(transcriptLines([command({ id: { gatekeeperId: 3, commandId: 'c-1' }, args: 'the Q3 numbers', commandPosition: 0 }, { skillName: 'chart' })]))
      .toEqual([{ kind: 'words', sequence: 1, author: 'Rita', by: 'user', at, text: '/chart the Q3 numbers', also: [] }])
    expect(transcriptLines([command({ id: { gatekeeperId: 3, commandId: 'c-1' }, args: 'Please the Q3 numbers', commandPosition: 6 }, { skillName: 'chart' })])[0])
      .toMatchObject({ text: 'Please /chart the Q3 numbers' })
    expect(transcriptLines([command({ id: { builtin: true, commandId: 'compact' }, args: '' })])[0]).toMatchObject({ text: '/compact' })
  })

  it('leaves out what a command was made into for the agent, whichever page the command is on', () => {
    expect(transcriptLines([
      entry(2, { type: 'message', author: rita, message: 'Draw a chart of the attached sheet, with…', generatedBySlashCommandSequence: 1 }),
      entry(3, { type: 'message', message: 'Here is the chart.' }),
    ]).map((line) => line.sequence)).toEqual([3])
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
