import { describe, expect, it } from 'vitest'
import type { AiChatMessage } from '@gadgets/workshop-shared/api'
import { continuesRun, outOfCreditsAt, toChatFeed, type ChatFeed, type ChatItem } from './chatItems'
import { DisclosureStore } from './DisclosureStore'
import { cardShownKeys, isCardExpanded, toggleCardExpanded } from './cardShown'
import recordedDevChat from './fixtures/dev-chat.json'
import { readFixture } from './fixtures/readFixture'
import { MockOverseer } from './mock/MockOverseer'
import { playThrough } from './mock/playThrough'
import {
  action,
  AGENT,
  agent,
  agentCallback,
  bindHook,
  call,
  changes,
  compactCommand,
  connectionRequest,
  error,
  FAST_AGENT,
  history,
  merge,
  observation,
  revert,
  slashCommand,
  useGadget,
  user,
  VIEWER,
  webFetchRequest,
  type MessageDraft,
  type MessageSource,
} from './mock/scenario'
import { SCENARIOS } from './mock/scenarios'

const viewer = { viewerId: VIEWER.id }
// A keep that made a commit for each of `gadgetIds`.
const kept = (...gadgetIds: number[]) => (sequence: number) => ({ ...merge()(sequence), commits: gadgetIds.map((gadgetId) => ({ gadgetId, commitId: `c${gadgetId}` })) })
const feed = (...sources: Parameters<typeof history>[0]) => toChatFeed(history(sources), viewer)
/** Everything the feed shows, top to bottom. */
const rows = ({ items, pinned }: ChatFeed): ChatItem[] => [...items, ...pinned]
const kinds = (result: ChatFeed) => rows(result).map(({ kind }) => kind)
const only = <K extends ChatItem['kind']>(result: ChatFeed, kind: K) =>
  rows(result).filter((item): item is Extract<ChatItem, { kind: K }> => item.kind === kind)

const read = (filename: string) => call('readFile', { filename })
const edit = (filename: string) => call('editFile', { filename, textToReplace: 'a', replacement: 'b' })
const run = (rest: { output?: string; error?: string } = { output: 'ok' }) => call('executeCode', { code: 'run()' }, rest)
const createGadget = (gadgetId: number, title = 'Report') => call('createGadget', { title, bindingName: 'REPORT' }, { output: { gadgetId } })
const created = (gadgetId: number) => changes({ author: AGENT, createdGadgets: [{ gadgetId, title: 'Report', bindingName: 'REPORT' }] })

const request = (state: 'pending' | 'accepted' | 'denied') =>
  connectionRequest({ vendorName: 'ClickHouse', reason: 'Read error rates.', resourceTitle: 'ClickHouse cluster', state })
const LABEL = { tag: 'jira.label', label: 'Label an issue' }
const noFallback = (result: ChatFeed) => only(result, 'notice').filter(({ notice }) => notice === 'unknown')

describe('toChatFeed', () => {
  describe('messages', () => {
    it('maps user and agent text in order, identified by sequence', () => {
      const result = feed(user('hi'), agent({ text: 'hello' }))
      expect(result.items).toMatchObject([
        { kind: 'user', id: 0, text: 'hi' },
        { kind: 'assistant', id: 1, text: 'hello' },
      ])
    })

    it('takes the views out of what the agent said, in order', () => {
      const [item] = only(feed(agent({ text: 'Pick one:\n\n<inline-html>\n<title>Plans</title>\n<button>B</button>\n</inline-html>' })), 'assistant')
      expect(item.parts).toEqual([
        { type: 'text', text: 'Pick one:\n\n' },
        { type: 'view', html: '<title>Plans</title>\n<button>B</button>', title: 'Plans', error: undefined },
      ])
    })

    it('draws the resources and formats a user mentioned as chips, where they typed them', () => {
      const capsule = {
        position: 6,
        length: 3,
        gatekeeperId: 3,
        description: { url: 'https://jira.example.com/PLAT-1', title: 'PLAT-1', snippet: '', suggestedBindingName: 'ISSUE', tsType: 'Issue' },
      }
      const format = { position: 15, length: 3, noun: 'Doc', icon: 'fileText' as const }
      const [item] = only(feed(user('Start [0] as a Doc now', { capsules: [capsule], formats: [format] })), 'user')

      expect(item.parts).toEqual([
        { type: 'text', text: 'Start ' },
        { type: 'capsule', title: 'PLAT-1', url: 'https://jira.example.com/PLAT-1' },
        { type: 'text', text: ' as a ' },
        { type: 'format', noun: 'Doc', icon: 'fileText' },
        { type: 'text', text: ' now' },
      ])
    })

    it('shows a message that opens with a quote as it was written', () => {
      const text = '> The chart now covers 12 weeks\n\nMake it 24'
      const [item] = only(feed(user(text)), 'user')
      expect(item.parts).toEqual([{ type: 'text', text }])
    })

    it('does not link a mention whose address is not a web page', () => {
      const capsule = {
        position: 0,
        length: 3,
        gatekeeperId: 3,
        description: { url: 'javascript:alert(1)', title: 'Trap', snippet: '', suggestedBindingName: 'X', tsType: 'X' },
      }
      const [item] = only(feed(user('[0]', { capsules: [capsule] })), 'user')
      expect(item.parts).toEqual([{ type: 'capsule', title: 'Trap', url: undefined }])
    })

    it('keeps a message that is only attachments', () => {
      const [item] = only(feed(user('', { attachments: [{ id: 'a', mimeType: 'application/pdf', name: 'brief.pdf', size: 10 }] })), 'user')
      expect(item).toMatchObject({ parts: [], attachments: [{ id: 'a', name: 'brief.pdf' }] })
    })

    it('says what its sender was looking at, by the title the gadget had then, apart from what it says', () => {
      const spot = { anchor: 'cell/B7', label: 'Q3 › cell B7', context: 'Net revenue: 1,204,331' }
      const [cell, whole, none] = only(feed(
        user('Why is this so low?', { focus: { gadgetId: 7, gadgetTitle: 'Budget', bindingName: 'BUDGET', spot } }),
        user('Tidy this up', { focus: { gadgetId: 7, gadgetTitle: 'Budget' } }),
        user('Thanks'),
      ), 'user')
      expect(cell).toMatchObject({ text: 'Why is this so low?', parts: [{ type: 'text', text: 'Why is this so low?' }] })
      expect(cell.focus).toEqual({ gadgetId: 7, title: 'Budget', spot })
      expect(whole.focus).toEqual({ gadgetId: 7, title: 'Budget' })
      expect(none.focus).toBeUndefined()
    })

    it('says what the sender of a message that waits for the agent was looking at', () => {
      const focus = { gadgetId: 7, title: 'Budget', spot: { anchor: 'cell/B7', label: 'Q3 › cell B7' } }
      const result = toChatFeed(history([user('go')]), { ...viewer, agentActive: true, steers: [{ text: 'Why is this so low?', unread: true, focus }] })
      expect(only(result, 'user').at(-1)).toMatchObject({ text: 'Why is this so low?', unread: true, focus })
    })

    it('says who sent a prompt that is not the viewer’s: a collaborator, or a gadget', () => {
      const gadget = { type: 'gadget', id: VIEWER.id, name: 'Inbox triage' } as const
      const other = { type: 'user', id: 'grace@example.com', name: 'Grace Hopper' } as const
      const result = feed(user('mine'), user('theirs', { author: other }), user('spawned', { author: gadget }))
      expect(only(result, 'user').map(({ from }) => from)).toEqual([undefined, 'Grace Hopper', 'Inbox triage'])
    })

    it('shows a slash command and the prompt it generated as one message: the command, not its expansion', () => {
      const result = feed(slashCommand({ name: 'review', args: 'the intro please', commandPosition: 0, expandsTo: 'Long generated prompt' }))
      expect(result.items).toMatchObject([{
        kind: 'user',
        id: 0,
        text: '/review the intro please',
        parts: [{ type: 'command', name: 'review' }, { type: 'text', text: ' the intro please' }],
      }])
    })

    it('puts a slash command back where it was typed', () => {
      const [item] = only(feed(slashCommand({ name: 'review', args: 'please the intro', commandPosition: 6 })), 'user')
      expect(item.text).toBe('please /review the intro')
    })

    it('shows the built-in /compact, which has no skill name', () => {
      expect(only(feed(compactCommand()), 'user')).toMatchObject([{ parts: [{ type: 'command', name: 'compact' }] }])
    })

    it('says who wrote a reply and when, and keeps what it thought first behind it rather than in the conversation', () => {
      const messages = history([agent({ text: 'Done', reasoning: 'Thinking it through' })])
      const result = toChatFeed(messages, viewer)
      expect(result.items).toEqual([{
        kind: 'assistant',
        id: 0,
        key: 'assistant:0',
        text: 'Done',
        parts: [{ type: 'text', text: 'Done' }],
        sender: 'Mock Model',
        sentAt: messages[0].timestamp,
        trace: [{ type: 'thinking', key: 'thinking:0', text: 'Thinking it through', label: 'Thinking it through' }],
      }])
      expect(result.work).toEqual([])
    })

    it('says how long a reply took from the message before it, the person’s or the agent’s', () => {
      const result = feed(user('go'), agent({ toolCalls: [read('a.ts')] }), agent({ text: 'Found it' }), agent({ text: 'And more' }))
      expect(only(result, 'assistant').map(({ workedFor }) => workedFor)).toEqual([120_000, 60_000])
      expect(only(feed(agent({ text: 'Hello' })), 'assistant')[0].workedFor).toBeUndefined()
    })

    it('says when a person’s message was sent', () => {
      const messages = history([user('hi'), slashCommand({ name: 'review', args: 'the intro', commandPosition: 0 })])
      expect(only(toChatFeed(messages, viewer), 'user').map(({ sentAt }) => sentAt)).toEqual([messages[0].timestamp, messages[1].timestamp])
    })

    it('draws consecutive messages from one sender as a run, unless the later one has its own heading', () => {
      const other = { type: 'user', id: 'grace@example.com', name: 'Grace Hopper' } as const
      const brief = { attachments: [{ id: 'a', mimeType: 'application/pdf', name: 'brief.pdf', size: 10 }] }
      const { items } = feed(
        user('one'),
        user('two'),
        user('three', { author: other }),
        user('', brief),
        user('with a file', brief),
        agent({ text: 'first' }),
        agent({ toolCalls: [read('a.ts')] }),
        agent({ text: 'second' }),
        user('four'),
      )
      expect(items.map((item, index) => continuesRun(items[index - 1], item))).toEqual([false, true, false, false, true, false, true, false])
    })

    it('hides what is only for the model, and agent steps that left nothing to show', () => {
      const nudge: MessageDraft = { type: 'agentNudge', text: 'continue', author: AGENT }
      const catalog: MessageDraft = { type: 'catalogChange', resources: [], author: AGENT }
      // What the agent is told of an action someone denied, which the action's own card says.
      const denied: MessageDraft = { type: 'actionDenied', actionId: 1, title: 'Edit "Sheet1"', author: AGENT }
      expect(rows(feed(nudge, catalog, denied, agent(), agent({ reasoning: 'only thinking' })))).toEqual([])
    })

    it('gives a kind it does not know a quiet row instead of failing', () => {
      const future = { type: 'holoCall', author: AGENT } as unknown as AiChatMessage
      const result = toChatFeed([{ ...future, chatId: 0, sequence: 0, timestamp: new Date(0) }])
      expect(result.items).toMatchObject([{ kind: 'notice', notice: 'unknown' }])
    })
  })

  describe('the work behind an answer', () => {
    it('is not part of the conversation: the steps since the last message are kept beside it', () => {
      const steps = [user('go'), agent({ toolCalls: [read('a.ts'), read('b.ts')] }), agent({ toolCalls: [run()] })]
      const working = feed(...steps)
      expect(kinds(working)).toEqual(['user'])
      expect(working.work.map(({ label }) => label)).toEqual(['Read a.ts', 'Read b.ts', 'Ran code'])

      // What it says next leaves those steps behind; what it does as it says it starts the next lot.
      const spoke = feed(...steps, agent({ text: 'Found it', toolCalls: [edit('a.ts')] }))
      expect(kinds(spoke)).toEqual(['user', 'assistant'])
      expect(spoke.work.map(({ label }) => label)).toEqual(['Edited a.ts'])
      expect(feed(...steps, agent({ text: 'Done' })).work).toEqual([])
    })

    it('goes with the message it led to: the steps since the message before, then what was thought last', () => {
      const result = feed(
        user('go'),
        agent({ reasoning: 'Check the worker', toolCalls: [read('a.ts')] }),
        observation({ title: 'PLAT-1' }),
        agent({ text: 'Found it', reasoning: 'The window is a constant', toolCalls: [edit('a.ts')] }),
        agent({ text: 'Done' }),
      )
      expect(only(result, 'assistant').map(({ text, trace }) => [text, trace.map((step) => (step.type === 'thinking' ? step.text : step.label))])).toEqual([
        ['Found it', ['Read a.ts', 'Read PLAT-1', 'The window is a constant']],
        ['Done', ['Edited a.ts']],
      ])
      // The thinking behind the silent step stays with what it did.
      expect(only(result, 'assistant')[0].trace[0]).toMatchObject({ reasoning: 'Check the worker' })
    })

    it('keeps a reply the same row while what led to it is unchanged', () => {
      const messages = history([user('go'), agent({ toolCalls: [read('a.ts')] }), agent({ text: 'Found it', reasoning: 'Hm' })])
      const before = toChatFeed(messages, viewer)
      const after = toChatFeed([...messages, ...history([agent({ text: 'More' })], 3)], viewer, before)
      expect(after.items[1]).toBe(before.items[1])
    })

    it('starts over with the next prompt, but not with a message that steers the turn', () => {
      const turn = [user('go'), agent({ toolCalls: [read('a.ts')] })]
      expect(feed(...turn, user('and now?')).work).toEqual([])
      expect(feed(...turn, user('shorter', { steered: true })).work.map(({ label }) => label)).toEqual(['Read a.ts'])
    })

    it('lists what the agent read through a tool as steps, between the calls that read it', () => {
      const result = feed(agent({ toolCalls: [run()] }), observation({ title: 'PLAT-1' }), observation({ title: 'PLAT-2' }), agent({ toolCalls: [run()] }))
      expect(kinds(result)).toEqual([])
      expect(result.work.map(({ type, label }) => [type, label])).toEqual([
        ['call', 'Ran code'], ['observation', 'Read PLAT-1'], ['observation', 'Read PLAT-2'], ['call', 'Ran code'],
      ])
    })

    it('keeps the thinking behind a silent step with the first thing it did', () => {
      const { work } = feed(agent({ reasoning: 'Check the worker', toolCalls: [read('worker.ts'), read('b.ts')] }))
      expect(work.map((entry) => entry.type === 'call' && entry.reasoning)).toEqual(['Check the worker', undefined])
    })

    it('shows a call’s code and output, and its failure, in its detail', () => {
      const { work } = feed(agent({ toolCalls: [call('executeCode', { code: 'run()' }, { output: '42' }), run({ error: 'Timed out' })] }))
      expect(work).toMatchObject([
        { sections: [{ label: 'Code', text: 'run()' }, { label: 'Output', text: '42' }] },
        { error: 'Timed out' },
      ])
    })

    it('uses the leading // comment of executeCode as its row label', () => {
      const { work } = feed(agent({
        toolCalls: [
          call('executeCode', { code: '// Fetch open pull requests\nexport default async function() {}' }),
        ],
      }))
      expect(work).toMatchObject([{ label: 'Fetch open pull requests' }])
    })

    it('keeps each step’s key as more are taken, so what was opened stays open', () => {
      const first = history([agent({ toolCalls: [read('a.ts')] })])
      const grown = [...first, ...history([agent({ toolCalls: [read('b.ts')] })], 1)]
      const before = toChatFeed(first)
      const after = toChatFeed(grown, {}, before)
      expect(after.work[0]).toBe(before.work[0])
      expect(toChatFeed(grown, {}, after).work).toBe(after.work)
    })
  })

  describe('artefacts', () => {
    it('moves what a turn produced below everything else in it', () => {
      const result = feed(
        user('make a report'),
        agent({ text: 'Creating it', toolCalls: [createGadget(1)] }),
        bindHook({ title: 'Daily refresh' }),
        agent({ text: 'Now filling it in', toolCalls: [edit('report.md')] }),
        agent({ text: 'All done' }),
        user('thanks'),
        agent({ text: 'Any time' }),
      )
      expect(kinds(result)).toEqual(['user', 'assistant', 'assistant', 'assistant', 'output', 'hook', 'user', 'assistant'])
    })

    it('keeps the open turn’s artefacts apart, to go under whatever is still streaming', () => {
      const result = feed(user('make a report'), agent({ text: 'Creating it', toolCalls: [createGadget(1)] }), agent({ toolCalls: [edit('report.md')] }))
      expect(result.items.map(({ kind }) => kind)).toEqual(['user', 'assistant'])
      expect(result.work).toMatchObject([{ label: 'Edited report.md' }])
      expect(result.pinned).toMatchObject([{ kind: 'output', workpieceId: 1, title: 'Report' }])
    })

    it('does not end a turn at a message that steered it', () => {
      const result = feed(
        user('make a report'),
        agent({ text: 'Creating it', toolCalls: [createGadget(1)] }),
        user('make it short', { steered: true }),
        agent({ text: 'Short it is' }),
        user('thanks'),
      )
      expect(kinds(result)).toEqual(['user', 'assistant', 'user', 'assistant', 'output', 'user'])
    })

    it('shows a created gadget as a card and not as a step; a failed creation stays a step', () => {
      const failed = call('createGadget', { title: 'Broken', bindingName: 'X' }, { error: 'Name taken' })
      const result = feed(agent({ toolCalls: [createGadget(1), failed] }))
      expect(result.pinned).toMatchObject([{ kind: 'output', workpieceId: 1 }])
      expect(result.work.map(({ label }) => label)).toEqual(['Created gadget Broken'])
    })

    it('marks a created gadget as a draft until its changes are accepted', () => {
      const creation = [agent({ toolCalls: [createGadget(1)] }), created(1)]
      expect(only(feed(...creation), 'output')).toMatchObject([{ draft: true }])
      expect(only(feed(...creation, merge()), 'output')).toMatchObject([{ draft: false }])
    })

    it('opens nothing for a creation that was discarded, and leaves it as the step it was', () => {
      const result = feed(agent({ toolCalls: [createGadget(1)] }), created(1), revert(1))
      expect(only(result, 'output')).toEqual([])
      expect(result.work).toMatchObject([{ label: 'Created gadget Report' }])
    })

    it('never calls a worktree a draft: it is private to the chat and needs no accepting', () => {
      const worktree = call('createWorktree', { title: 'Fix branch', bindingName: 'FIX', commitId: 'a'.repeat(40) }, { output: { worktreeId: 9, baseCommit: 'a'.repeat(40) } })
      expect(only(feed(agent({ toolCalls: [worktree] })), 'output')).toMatchObject([{ type: 'worktree', workpieceId: 9, draft: false }])
    })

    it('leaves an approval the agent waited on where it was decided: below what was written while it waited, above what came after', () => {
      const messages = history([
        user('file it'),
        agent({ text: 'Filing' }),
        action({ title: 'Post', state: 'approved', awaitDecision: true }),
        agent({ text: 'Written while it waited' }),
        agent({ text: 'Written after' }),
        agent({ toolCalls: [createGadget(1)] }),
      ])
      const answeredAt = (time: number) => {
        const waited = messages[2] as Extract<AiChatMessage, { type: 'action' }>
        const answered: AiChatMessage = { ...waited, actionLog: { ...waited.actionLog!, appliedAt: new Date(time) } }
        return messages.with(2, answered)
      }
      const decidedAt = (time: number) => toChatFeed(answeredAt(time), viewer)

      const between = decidedAt((messages[3].timestamp.getTime() + messages[4].timestamp.getTime()) / 2)
      expect(kinds(between)).toEqual(['user', 'assistant', 'assistant', 'action', 'assistant', 'output'])

      // Decided after everything said so far, it stays where it waited, among what the turn produced,
      // rather than moving up out of it, and goes with it once the next turn starts.
      const last = decidedAt(messages[5].timestamp.getTime() + 1)
      expect(kinds(last)).toEqual(['user', 'assistant', 'assistant', 'assistant', 'action', 'output'])
      expect(last.pinned).toMatchObject([{ kind: 'action', state: 'approved' }, { kind: 'output' }])
      const [thanks] = history([user('thanks')])
      const next = toChatFeed([...answeredAt(messages[5].timestamp.getTime() + 1), { ...thanks, sequence: messages.length, timestamp: new Date(messages[5].timestamp.getTime() + 2) }], viewer)
      expect(kinds(next)).toEqual(['user', 'assistant', 'assistant', 'assistant', 'action', 'output', 'user'])
      expect(next.pinned).toEqual([])
    })

    it('keeps an action that waits for the changes to be kept where it was made, before and after it is decided', () => {
      const made = [user('file it'), agent({ text: 'Filing' })]
      const waiting = feed(...made, action({ title: 'Post' }), agent({ text: 'Meanwhile' }))
      expect(waiting.pinned).toEqual([])
      expect(waiting.items.map(({ kind }) => kind)).toEqual(['user', 'assistant', 'action', 'assistant'])
      expect(only(waiting, 'action')).toMatchObject([{ state: 'pending', waitsForKeep: true, inline: true }])

      for (const state of ['approved', 'denied'] as const) {
        const decided = toChatFeed(history([...made, action({ title: 'Post', state }), agent({ text: 'Meanwhile' })]), viewer, waiting)
        expect(decided.pinned).toEqual([])
        expect(decided.items.map(({ key }) => key)).toEqual(waiting.items.map(({ key }) => key))
      }
    })

    it('keeps an approval the agent waits on under the answer while it waits, and takes one decided before anything else was said as decided where it was asked', () => {
      const waiting = feed(user('file it'), agent({ text: 'Filing' }), action({ title: 'Create issue', awaitDecision: true }), agent({ text: 'Meanwhile' }))
      expect(kinds(waiting)).toEqual(['user', 'assistant', 'assistant', 'action'])
      expect(waiting.pinned).toMatchObject([{ kind: 'action', state: 'pending', resolution: undefined }])

      const decided = feed(
        user('file it'),
        agent({ text: 'Filing' }),
        action({ title: 'Create issue', state: 'approved', awaitDecision: true }),
        action({ title: 'Post', state: 'denied', awaitDecision: true }),
        agent({ text: 'Done' }),
      )
      expect(kinds(decided)).toEqual(['user', 'assistant', 'action', 'action', 'assistant'])
      expect(decided.pinned).toEqual([])
      expect(only(decided, 'action').map(({ state, resolution }) => [state, resolution])).toEqual([
        ['approved', 'Approved by Ada Lovelace'],
        ['denied', 'Denied by Ada Lovelace'],
      ])
    })

    it('shows an action a standing rule approved where it happened, already decided', () => {
      const result = feed(agent({ text: 'Labelling' }), action({ title: 'Label', kind: LABEL, autoApprovedBy: VIEWER }), agent({ text: 'Labelled' }))
      expect(kinds(result)).toEqual(['assistant', 'action', 'assistant'])
      expect(only(result, 'action')).toMatchObject([{ title: 'Label', state: 'approved', resolution: 'Auto-approved', rule: undefined }])
    })

    it('offers a standing approval only for a pending action whose gatekeeper allows one', () => {
      const result = feed(action({ title: 'Label', kind: LABEL }), action({ title: 'Create issue' }), action({ title: 'Relabel', kind: LABEL, state: 'approved' }))
      const rules = Object.fromEntries(only(result, 'action').map(({ title, rule }) => [title, rule]))
      expect(rules).toEqual({ Label: { gatekeeperId: 7, actionKind: LABEL }, 'Create issue': undefined, Relabel: undefined })
    })

    it('marks a pending action that creates something, to ask where, and not once it is decided', () => {
      const result = feed(action({ title: 'Create Document', creation: true }), action({ title: 'Made', creation: true, state: 'approved' }), action({ title: 'Post' }))
      const creations = Object.fromEntries(only(result, 'action').map(({ title, creation }) => [title, creation]))
      expect(creations).toEqual({ 'Create Document': { gatekeeperId: 7 }, Made: undefined, Post: undefined })
    })

    it('marks the pending actions keeping applies, and not one the agent waits on, nor a creation', () => {
      const result = feed(
        action({ title: 'Post' }),
        action({ title: 'Reply', awaitDecision: true }),
        action({ title: 'Create Document', creation: true }),
        action({ title: 'Posted', state: 'approved' }),
      )
      expect(Object.fromEntries(only(result, 'action').map(({ title, waitsForKeep }) => [title, waitsForKeep])))
        .toEqual({ Post: true, Reply: false, 'Create Document': false, Posted: false })
    })

    it('marks a pending action its organization requires approval for, which even Auto asks about', () => {
      const result = feed(action({ title: 'Send email' }), action({ title: 'Label', kind: LABEL }), action({ title: 'Sent', state: 'approved' }))
      expect(Object.fromEntries(only(result, 'action').map(({ title, needsApproval }) => [title, needsApproval])))
        .toEqual({ 'Send email': true, Label: false, Sent: false })
    })

    it('leaves out of the keep one kept already, which waits only for what it changes to be created', () => {
      const result = feed(action({ title: 'Create Document', creation: true }), action({ title: 'Write intro', accepted: true }), action({ title: 'Label' }))
      expect(only(result, 'action').map(({ title, kept, waitsForKeep, needsApproval }) => [title, kept, waitsForKeep, needsApproval])).toEqual([
        ['Write intro', true, false, false], ['Label', false, true, true], ['Create Document', false, false, true],
      ])
      expect(only(toChatFeed(history([action({ title: 'Write intro', kind: LABEL, accepted: true })]), { ...viewer, automatic: true }), 'action'))
        .toMatchObject([{ kept: true, goesAhead: false }])
    })

    it('goes on asking about a creation kept with the rest, which still waits to be saved', () => {
      const [made] = only(feed(action({ title: 'Create Document', creation: true, accepted: true })), 'action')
      expect(made).toMatchObject({ kept: false, waitsForKeep: false, needsApproval: true, creation: { gatekeeperId: expect.any(Number) } })
    })

    it('says why one could not be applied, while it still waits', () => {
      const [failed, fine] = only(feed(action({ title: 'Relabel', applyError: 'The board is read-only' }), action({ title: 'Label' })), 'action')
      expect(failed.failure).toEqual({ message: 'Couldn’t apply this: The board is read-only.', retryable: true })
      expect(fine.failure).toBeUndefined()
      expect(only(feed(action({ title: 'Edit cells', applyError: 'The cells changed', final: true })), 'action')[0].failure)
        .toEqual({ message: 'Couldn’t apply this: The cells changed. It can only be denied.', retryable: false })
      expect(only(feed(action({ title: 'Relabel', state: 'denied', applyError: 'The board is read-only.' })), 'action')[0].failure).toBeUndefined()
    })

    describe('in Auto', () => {
      const auto = { ...viewer, automatic: true, agentActive: true }

      it('says an action still waiting once the turn is over waits, as one left behind another that needs approval does', () => {
        const left = history([action({ title: 'Label', kind: LABEL })])
        expect(only(toChatFeed(left, auto), 'action')).toMatchObject([{ goesAhead: true, waitsForKeep: true }])
        expect(only(toChatFeed(left, { ...auto, agentActive: false }), 'action')).toMatchObject([{ goesAhead: false, waitsForKeep: true }])
      })

      it('keeps an action the chat applies by itself where it was made, before and after it is applied', () => {
        const before = toChatFeed(history([agent({ text: 'Labelling' }), action({ title: 'Label', kind: LABEL }), agent({ text: 'Labelled' })]), auto)
        expect(before.pinned).toEqual([])
        expect(before.items.map(({ kind }) => kind)).toEqual(['assistant', 'action', 'assistant'])
        expect(only(before, 'action')).toMatchObject([{ title: 'Label', state: 'pending', goesAhead: true }])

        const after = toChatFeed(history([agent({ text: 'Labelling' }), action({ title: 'Label', kind: LABEL, autoApprovedBy: VIEWER }), agent({ text: 'Labelled' })]), auto, before)
        expect(after.pinned).toEqual([])
        expect(after.items.map(({ key }) => key)).toEqual(before.items.map(({ key }) => key))
        expect(only(after, 'action')).toMatchObject([{ state: 'approved', goesAhead: false, resolution: 'Auto-approved' }])
      })

      it('does not go ahead with an action a person is required for, a creation, or one that was tried and failed', () => {
        const result = toChatFeed(
          history([
            action({ title: 'Send email' }),
            action({ title: 'Create Document', kind: LABEL, creation: true }),
            action({ title: 'Relabel', kind: LABEL, applyError: 'The board is read-only.' }),
            action({ title: 'Label', kind: LABEL }),
          ]),
          auto,
        )
        expect(Object.fromEntries(only(result, 'action').map(({ title, goesAhead }) => [title, goesAhead])))
          .toEqual({ 'Send email': false, 'Create Document': false, Relabel: false, Label: true })
        // The creation asks where, under the turn: the others are where they were made, for the keep to ask about.
        expect(result.pinned.map((item) => item.kind === 'action' && item.title)).toEqual(['Create Document'])
      })

      it('leaves one that was to go ahead where it is, though a person then applied it, or applying it failed', () => {
        const before = toChatFeed(history([agent({ text: 'Labelling' }), action({ title: 'Label', kind: LABEL }), agent({ text: 'Labelled' })]), auto)
        for (const then of [action({ title: 'Label', kind: LABEL, state: 'approved' }), action({ title: 'Label', kind: LABEL, applyError: 'The board is read-only.' })]) {
          const after = toChatFeed(history([agent({ text: 'Labelling' }), then, agent({ text: 'Labelled' })]), auto, before)
          expect(after.pinned).toEqual([])
          expect(after.items.map(({ key }) => key)).toEqual(before.items.map(({ key }) => key))
          expect(only(after, 'action')).toMatchObject([{ goesAhead: false, inline: true }])
        }
      })

      it('asks about one the agent waits on that Auto left to a person, which nothing else would', () => {
        const waited = history([action({ title: 'Send email' }), action({ title: 'Rename', kind: LABEL, awaitDecision: true })])
        // As it is made, before the chat says anyone is waited on: Auto is about to apply it.
        expect(only(toChatFeed(waited, auto), 'action').map(({ goesAhead }) => goesAhead)).toEqual([false, true])
        // Held behind the email, which needs approval: the agent waits, and its row has the answers.
        const held = only(toChatFeed(waited, { ...auto, awaited: true }), 'action')
        expect(held.map(({ goesAhead, waitsForKeep }) => [goesAhead, waitsForKeep])).toEqual([[false, true], [false, false]])
        // What it does not wait on still goes ahead as the turn ends.
        expect(only(toChatFeed(history([action({ title: 'Label', kind: LABEL })]), { ...auto, awaited: true }), 'action')).toMatchObject([{ goesAhead: true }])
      })

      it('says the same of one applied automatically whatever the chat’s mode is now', () => {
        const applied = history([action({ title: 'Label', kind: LABEL, autoApprovedBy: VIEWER })])
        const inAuto = toChatFeed(applied, auto)
        const inReview = toChatFeed(applied, viewer, inAuto)
        expect([inAuto, inReview].map((result) => only(result, 'action')[0].resolution)).toEqual(['Auto-approved', 'Auto-approved'])
      })

      it('goes ahead with nothing in Review', () => {
        const result = feed(action({ title: 'Label', kind: LABEL }))
        expect(only(result, 'action')).toMatchObject([{ goesAhead: false, waitsForKeep: true }])
      })
    })

    it('warns when a pending action’s description leaves out part of what it sends', () => {
      const result = feed(action({ title: 'Post', incomplete: true }), action({ title: 'Create issue' }))
      expect(only(result, 'action').map(({ incomplete }) => incomplete)).toEqual([true, false])
    })

    it('shows a hook with whether it is on, and a deleted one without a way to toggle it', () => {
      const result = feed(bindHook({ title: 'New issue', enabled: false }), bindHook({ title: 'Old', deleted: true }))
      expect(only(result, 'hook')).toMatchObject([{ title: 'New issue', enabled: false, hookId: expect.any(Number) }, { title: 'Old', hookId: undefined }])
    })

    it('keeps a connection request under the answer until it is answered, then where it was asked', () => {
      const result = feed(
        user('chart the errors'),
        request('accepted'),
        agent({ text: 'Connected. Deploys would need Grafana.' }),
        request('pending'),
        agent({ text: 'Meanwhile, the chart.' }),
        request('denied'),
      )
      expect(kinds(result)).toEqual(['user', 'connection', 'assistant', 'assistant', 'connection', 'connection'])
      expect(only(result, 'connection').map(({ state, scope }) => [state, scope])).toEqual([
        ['connected', 'ClickHouse cluster'], ['denied', 'ClickHouse cluster'], ['pending', 'ClickHouse cluster'],
      ])
      expect(result.pinned).toMatchObject([{ kind: 'connection', state: 'pending' }])
    })

    // Its gadget's code calls one kind's binding, so setting it up offers only that kind.
    it('says which kind of model the agent asked for, and nothing of a model for a service', () => {
      const model = (resourceTypeId: string) =>
        connectionRequest({ vendorId: 'ai-model', vendorName: 'AI model', reason: 'Summarize notes.', resourceTypeId })
      const result = feed(model('language'), model('decision'), request('pending'))
      expect(only(result, 'connection').map(({ modelKind }) => modelKind)).toEqual(['language', 'decision', undefined])
    })

    it('keeps page fetches waiting under the answer, the last of several offering to approve the others with it', () => {
      const result = feed(
        user('compare the prices'),
        webFetchRequest('https://a.example/p', 'approved'),
        webFetchRequest('https://b.example/p'),
        webFetchRequest('https://c.example/p'),
        agent({ text: 'Waiting on you.' }),
      )
      expect(kinds(result)).toEqual(['user', 'webFetch', 'assistant', 'webFetch', 'webFetch'])
      const [decided, first, last] = only(result, 'webFetch')
      expect(decided).toMatchObject({ state: 'approved', url: 'https://a.example/p' })
      expect(first!.others).toBeUndefined()
      expect(last!.others).toEqual([first!.requestId])
    })

    it('offers no approve-all for one fetch waiting', () => {
      const [item] = only(feed(user('go'), webFetchRequest('https://a.example/p')), 'webFetch')
      expect(item).toMatchObject({ state: 'pending', others: undefined })
    })
  })

  describe('system rows', () => {
    it('marks keeps and discards, as the viewer’s own or by name, but not edits, which are what waits to be kept', () => {
      const other = { type: 'user', id: 'grace@example.com', name: 'Grace Hopper' } as const
      const result = feed(changes({ author: AGENT }), merge(), changes({ author: other }), revert(2, other), changes(), merge(other), changes(), merge())
      expect(only(result, 'divider').map(({ marks, label }) => [marks, label])).toEqual([
        ['merge', 'You kept changes'],
        ['revert', 'Grace Hopper discarded changes'],
        ['merge', 'Grace Hopper kept changes'],
        ['merge', 'You kept changes'],
      ])
    })

    it('names what a keep kept where the conversation made it, and counts it where it did not or there are more', () => {
      const made = changes({ author: AGENT, createdGadgets: [{ gadgetId: 1, title: 'Report', bindingName: 'REPORT' }, { gadgetId: 2, title: 'Notes', bindingName: 'NOTES' }] })
      const labels = (...messages: MessageSource[]) => only(feed(made, ...messages), 'divider').map(({ label }) => label)
      expect(labels(kept(1))).toEqual(['You kept changes to “Report”'])
      expect(labels(kept(1, 2, 2))).toEqual(['You kept changes to “Report” and “Notes”'])
      expect(labels(kept(1, 9))).toEqual(['You kept changes to 2 gadgets'])
      expect(labels(kept(1, 2, 9))).toEqual(['You kept changes to 3 gadgets'])
      expect(labels(kept(9))).toEqual(['You kept changes'])
    })

    it('puts what someone did after an answer below what the answer produced', () => {
      const turn = [user('make a report'), agent({ text: 'Here it is', toolCalls: [createGadget(1)] }), created(1), changes(), merge()]
      const open = feed(...turn)
      expect(kinds(open)).toEqual(['user', 'assistant', 'output', 'divider'])
      expect(open.pinned).toMatchObject([{ kind: 'output', draft: false }, { label: 'You kept changes' }])

      expect(kinds(feed(...turn, user('thanks')))).toEqual(['user', 'assistant', 'output', 'divider', 'user'])
    })

    it('leaves it where it happened when the agent carried on afterwards', () => {
      const result = feed(
        user('make a report'),
        agent({ text: 'Creating it', toolCalls: [createGadget(1)] }),
        changes(),
        agent({ text: 'I see your edits; finishing up' }),
        merge({ type: 'user', id: 'grace@example.com', name: 'Grace Hopper' }),
      )
      expect(rows(result).map((row) => (row.kind === 'divider' ? row.label : row.kind))).toEqual([
        'user', 'assistant', 'assistant', 'output', 'Grace Hopper kept changes',
      ])
    })

    it('shows nothing for the agent’s own edits or the storage migration’s record', () => {
      expect(rows(feed(changes({ author: AGENT }), changes({ conversionBoundary: true })))).toEqual([])
    })

    it('offers Retry on the chat’s last error only, and only while no agent is running', () => {
      const messages = history([error('first'), user('again'), error('second')])
      expect(only(toChatFeed(messages), 'error').map(({ recovery }) => recovery)).toEqual([undefined, 'retry'])
      expect(only(toChatFeed(messages, { agentActive: true }), 'error').map(({ recovery }) => recovery)).toEqual([undefined, undefined])
      expect(only(toChatFeed([...messages, ...history([user('more')], 3)]), 'error').map(({ recovery }) => recovery)).toEqual([undefined, undefined])
    })

    it('shows nothing for the error a stopped turn ends with', () => {
      const result = feed(
        user('go'), agent({ text: 'Working on it' }), error('The user stopped the agent.', { code: 'stopped' }),
        user('again'), error('User requested to stop agent.'), user('once more'), error('Overloaded'),
      )
      expect(only(result, 'error')).toMatchObject([{ text: 'Overloaded', recovery: 'retry' }])
    })

    it('offers Continue, not Retry, when the credits ran out', () => {
      expect(only(feed(error('Out of credits', { code: 'usage_limit' })), 'error')).toMatchObject([{ usageLimit: true, recovery: 'continue' }])
    })

    it('offers no Retry for a turn refused because the workspace is full, only the way on elsewhere, on the last', () => {
      const full = error('This workspace’s storage is full (9.6 of 10 GB used), so the agent can’t run.', { code: 'storage_full' })
      const messages = history([user('go'), full, user('again'), full])
      expect(only(toChatFeed(messages), 'error').map(({ recovery }) => recovery)).toEqual([undefined, 'elsewhere'])
      expect(only(toChatFeed(messages, { agentActive: true }), 'error').map(({ recovery }) => recovery)).toEqual([undefined, undefined])
      expect(only(toChatFeed(messages), 'error')[1]).toMatchObject({ usageLimit: false, text: expect.stringContaining('9.6 of 10 GB used') })
    })

    it('says the credits ran out only while the chat ends there and the agent is not at work', () => {
      const ranOut = [user('go'), error('Out of credits', { code: 'usage_limit' })]
      expect(outOfCreditsAt(feed(...ranOut).items)).toBe(only(feed(...ranOut), 'error')[0].key)
      expect(outOfCreditsAt(toChatFeed(history(ranOut), { agentActive: true }).items)).toBeUndefined()
      expect(outOfCreditsAt(feed(...ranOut, user('again')).items)).toBeUndefined()
      // Any other error is retried instead.
      expect(outOfCreditsAt(feed(user('go'), error('Overloaded')).items)).toBeUndefined()
    })

    it('leaves another model taking over to the messages’ details', () => {
      const result = feed(agent({ text: 'one' }), agent({ author: FAST_AGENT, text: 'two' }))
      expect(result.items).toMatchObject([
        { kind: 'assistant', sender: 'Mock Model' },
        { kind: 'assistant', sender: 'Mock Model Fast', text: 'two' },
      ])
    })

    it('marks where the context was cut by a compaction that ran on its own, once the messages before it are loaded', () => {
      const messages = history([user('old'), agent({ text: 'old answer' }), user('recent'), agent({ text: 'recent answer' })])
      expect(kinds(toChatFeed(messages, { compactedTo: 2 }))).toEqual(['user', 'assistant', 'divider', 'user', 'assistant'])
      expect(kinds(toChatFeed(messages.slice(2), { compactedTo: 2 }))).toEqual(['user', 'assistant'])
    })

    it('answers /compact under the command, not back where the context was cut', () => {
      const messages = history([user('old'), agent({ text: 'old answer' }), user('recent'), agent({ text: 'recent answer' }), compactCommand()])
      const asked = toChatFeed(messages, { compactedTo: 2 })
      expect(kinds(asked)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'divider'])
      expect(asked.items.at(-1)).toMatchObject({ marks: 'compaction', label: 'Context compacted' })
      // Until the compaction has happened there is nothing to say.
      expect(kinds(toChatFeed(messages))).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    })

    it('says where a compaction cut, for its summary to be read by, and how much it left in full', () => {
      const messages = history([user('old'), agent({ text: 'old answer' }), user('recent'), agent({ text: 'recent answer' }), compactCommand()])
      // One that ran on its own is announced at the cut: everything above it is summed up.
      expect(only(toChatFeed(messages.slice(0, 4), { compactedTo: 2 }), 'divider')).toMatchObject([{ compactedTo: 2, kept: 0 }])
      // One asked for is announced under the command: what was said from the cut to there was kept.
      expect(only(toChatFeed(messages, { compactedTo: 2 }), 'divider')).toMatchObject([{ compactedTo: 2, kept: 2 }])
      expect(only(toChatFeed(messages, { compactedTo: 4 }), 'divider')).toMatchObject([{ compactedTo: 4, kept: 0 }])
      // With the cut further back than is loaded, how much was kept cannot be counted.
      const tail = toChatFeed(messages.slice(3), { compactedTo: 2 })
      expect(only(tail, 'divider')).toMatchObject([{ compactedTo: 2 }])
      expect(only(tail, 'divider')[0].kept).toBeUndefined()
      // What people did to the changes has no summary.
      expect(only(feed(user('go'), agent({ text: 'done' }), revert(1)), 'divider')[0].compactedTo).toBeUndefined()
    })

    it('keeps a gadget use with the agent’s other steps, once per run', () => {
      const result = feed(user('check the board'), useGadget(), useGadget(), agent({ toolCalls: [read('a.ts')] }), useGadget(), agent({ text: 'Done' }))
      expect(kinds(result)).toEqual(['user', 'assistant'])
      expect(only(result, 'assistant')[0].trace.map((step) => (step.type === 'call' ? step.label : step.type))).toEqual(['Used the gadget', 'Read a.ts', 'Used the gadget'])
    })

    it('shows a call delivered to a run, which is what it is asked to do', () => {
      const result = toChatFeed(history([agentCallback('onTicket', '{ key: "PLAT-1" }', 'TICKETS')]), { ...viewer, isRun: true })
      expect(only(result, 'notice')).toMatchObject([
        { notice: 'callback', text: 'onTicket() with env.TICKETS', detail: '{ key: "PLAT-1" }' },
      ])
    })

    it('makes the calls delivered to any other chat the first steps of the turn they start', () => {
      const result = toChatFeed(history([
        agentCallback('reportFindings', '"Lisbon"', 'reportFindings_ARGS_1'),
        agentCallback('reportFindings', '"Porto"', 'reportFindings_ARGS_2'),
        agent({ text: 'Both are in.' }),
      ]), viewer)
      expect(only(result, 'notice')).toEqual([])
      expect(only(result, 'assistant')[0].trace).toMatchObject([
        { type: 'call', label: 'Received reportFindings()', sections: [{ label: 'Arguments', text: '"Lisbon"' }] },
        { type: 'call', label: 'Received reportFindings()', sections: [{ label: 'Arguments', text: '"Porto"' }] },
      ])
    })
  })

  describe('identity', () => {
    it('returns the same rows for messages that did not change', () => {
      const messages = history([user('hi'), agent({ text: 'hello', toolCalls: [read('a.ts')] }), action({ title: 'Create issue' }), user('next')])
      const before = toChatFeed(messages, viewer)
      const after = toChatFeed([...messages, ...history([agent({ text: 'more' })], 4)], viewer, before)

      expect(after.items.slice(0, before.items.length)).toEqual(before.items)
      after.items.slice(0, before.items.length).forEach((item, index) => expect(item).toBe(before.items[index]))
      expect(toChatFeed(messages, viewer, before).items).toBe(before.items)
    })

    it('rebuilds only the row whose message was delivered again', () => {
      const hook = bindHook({ title: 'New issue' })
      const messages = history([user('hi'), hook, agent({ text: 'watching' })])
      const before = toChatFeed(messages, viewer)
      const switchedOff = { ...messages[1], actionLog: { ...hook.actionLog!, enabled: false } } as AiChatMessage
      const after = toChatFeed([messages[0], switchedOff, messages[2]], viewer, before)

      expect(after.items).toBe(before.items)
      expect(after.pinned).toMatchObject([{ kind: 'hook', enabled: false }])
      expect(after.pinned[0]).not.toBe(before.pinned[0])
    })

    it('attaches traceSpan for multi-step traces, skips single-step traces, and hydrates traceTitle from activityTitles', () => {
      const messages = history([
        user('Check webhook'),
        agent({ toolCalls: [read('a.ts'), read('b.ts')] }),
        agent({ text: 'Checked both files.' }),
        user('Read one more'),
        agent({ toolCalls: [read('c.ts')] }),
        agent({ text: 'Checked one file.' }),
      ])
      const unnamed = toChatFeed(messages, viewer)
      const replies = unnamed.items.filter((item) => item.kind === 'assistant')
      expect(replies[0].traceSpan).toEqual({ kind: 'phase', firstSequence: 1, lastSequence: 1 })
      expect(replies[0].traceTitle).toBeUndefined()
      expect(replies[1].traceSpan).toBeUndefined()

      const named = toChatFeed(messages, { ...viewer, activityTitles: new Map([['p:1:1', 'Checked webhook modules']]) }, unnamed)
      const namedReplies = named.items.filter((item) => item.kind === 'assistant')
      expect(namedReplies[0].traceTitle).toBe('Checked webhook modules')
      expect(namedReplies[0]).not.toBe(replies[0])
      expect(namedReplies[1]).toBe(replies[1])
    })

    it('groups thought + single tool call into one collapsible phase and rolls up 3+ settled work phases into one TurnRollupItem', () => {
      const messages = history([
        user('Update the dashboard'),
        agent({ toolCalls: [read('src/schema.ts')] }),
        agent({ reasoning: '**Inspecting schema**\nChecking fields.', text: 'Checked the schema.' }),
        agent({
          toolCalls: [edit('src/worker.ts'), edit('src/chart.tsx')],
        }),
        agent({ text: 'Updated worker and chart.' }),
        agent({
          toolCalls: [call('executeCode', { code: '// Verify chart output\nexport default async () => 1' }, { output: 'ok' })],
        }),
        agent({ text: 'All set and verified.' }),
      ])

      // While active, the trailing turn stays unrolled so live handoff is unaffected.
      const live = toChatFeed(messages, { ...viewer, agentActive: true })
      expect(live.items.some((item) => item.kind === 'rollup')).toBe(false)
      // Phase 1 (thought + single call) gets a traceSpan so it collapses to 1 row.
      const firstLiveReply = live.items.find((item) => item.kind === 'assistant' && item.id === 2)
      expect(firstLiveReply?.kind === 'assistant' && firstLiveReply.traceSpan).toEqual({
        kind: 'phase',
        firstSequence: 1,
        lastSequence: 1,
      })

      // Once settled, all 3 work phases + intermediate updates fold into one TurnRollupItem above the final reply.
      const settled = toChatFeed(messages, {
        ...viewer,
        agentActive: false,
        activityTitles: new Map([['r:1:5', 'Updated and verified dashboard']]),
      })
      expect(settled.items.map((item) => item.kind)).toEqual(['user', 'rollup', 'assistant'])
      expect(settled.items[1]).toMatchObject({
        kind: 'rollup',
        rollupSpan: { kind: 'rollup', firstSequence: 1, lastSequence: 5 },
        title: 'Updated and verified dashboard',
        stepCount: 5,
      })
      const rollup = only(settled, 'rollup')[0]
      expect(rollup.entries.map((entry) => entry.text)).toEqual(['Checked the schema.', 'Updated worker and chart.'])
      expect(rollup.trailingTrace).toHaveLength(1)
      expect(settled.items[2]).toMatchObject({
        kind: 'assistant',
        text: 'All set and verified.',
        trace: [],
      })

      // Rebuilding with the same messages and context reuses the rollup, nested entries, and final row.
      const rebuilt = toChatFeed(messages, {
        ...viewer,
        agentActive: false,
        activityTitles: new Map([['r:1:5', 'Updated and verified dashboard']]),
      }, settled)
      expect(rebuilt.items).toBe(settled.items)

      // A queued steer at the end of an active turn does not cause the active turn to roll up.
      const activeWithSteer = toChatFeed(messages, {
        ...viewer,
        agentActive: true,
        steers: [{ text: 'Also check mobile', unread: true }],
      })
      expect(activeWithSteer.items.some((item) => item.kind === 'rollup')).toBe(false)
    })

    it('keeps rollups inside a single closeTurn() boundary and never folds interactive view bubbles', () => {
      const callbackBoundary = history([
        user('Start the deploy'),
        agent({ toolCalls: [read('src/worker.ts')] }),
        agent({ text: 'First turn answer.' }),
        {
          type: 'agentCallback',
          author: { type: 'agent', id: 'agent', name: 'Agent' },
          methodName: 'onDeploy',
          argsSummary: 'done',
        },
        agent({ toolCalls: [edit('src/worker.ts')] }),
        agent({ text: 'Callback phase 1.' }),
        agent({ toolCalls: [edit('src/chart.tsx')] }),
        agent({ text: 'Callback phase 2.' }),
      ])
      const acrossCallback = toChatFeed(callbackBoundary, { ...viewer, agentActive: false })
      expect(acrossCallback.items.some((item) => item.kind === 'rollup')).toBe(false)
      expect(acrossCallback.items.filter((item) => item.kind === 'assistant').map((item) => item.text)).toEqual([
        'First turn answer.',
        'Callback phase 1.',
        'Callback phase 2.',
      ])

      const withView = history([
        user('Compare plans'),
        agent({ toolCalls: [read('src/plans.ts')] }),
        agent({ text: 'Pick a plan:\n\n<inline-html>\n<title>Plans</title>\n<div>Plan A</div>\n</inline-html>' }),
        agent({ toolCalls: [edit('src/worker.ts')] }),
        agent({ text: 'Updated worker.' }),
        agent({ toolCalls: [edit('src/chart.tsx')] }),
        agent({ text: 'All done.' }),
      ])
      const viewFeed = toChatFeed(withView, { ...viewer, agentActive: false })
      expect(viewFeed.items.some((item) => item.kind === 'rollup')).toBe(false)
      expect(viewFeed.items.some((item) => item.kind === 'assistant' && item.parts.some((p) => p.type === 'view'))).toBe(true)

      // Active turn split by an inline view must NOT roll up the earlier replies before the turn ends.
      const activeWithView = history([
        user('Build dashboard'),
        agent({ toolCalls: [read('src/a.ts')] }),
        agent({ text: 'Phase 1.' }),
        agent({ toolCalls: [edit('src/a.ts')] }),
        agent({ text: 'Phase 2.' }),
        agent({ toolCalls: [edit('src/b.ts')] }),
        agent({ text: 'Preview:\n\n<inline-html>\n<title>Dash</title>\n<div>Hi</div>\n</inline-html>' }),
        agent({ toolCalls: [edit('src/c.ts')] }),
        agent({ text: 'Still tweaking.' }),
      ])
      const liveViewFeed = toChatFeed(activeWithView, { ...viewer, agentActive: true })
      expect(liveViewFeed.items.some((item) => item.kind === 'rollup')).toBe(false)
    })
  })

  describe('recorded chats', () => {
    it.each(SCENARIOS.map((scenario) => [scenario.id, scenario] as const))('renders every message of the %s scenario', async (_id, scenario) => {
      expect(noFallback(toChatFeed(scenario.history, viewer))).toEqual([])

      const played = toChatFeed(await playThrough(new MockOverseer(scenario)), viewer)
      expect(noFallback(played)).toEqual([])
      const keys = rows(played).map(({ key }) => key)
      expect(new Set(keys).size).toBe(keys.length)
    })

    it('renders a chat recorded from a real backend', () => {
      const messages = readFixture(recordedDevChat)
      expect(messages[0].timestamp).toBeInstanceOf(Date)
      expect(toChatFeed(messages, { viewerId: 'dev' }).items).toMatchObject([
        { kind: 'user', text: 'First message from startConversation', from: undefined },
        { kind: 'user', text: 'Second message, sent live', from: undefined },
      ])
    })
  })

  describe('action turn grouping and preview toggle persistence', () => {
    it('tracks turn identity across loadEarlier and preserves explicit preview choices when defaults flip', () => {
      const first = action({ title: 'Create Story 1' })
      const second = action({ title: 'Create Story 2' })
      const nextTurn = action({ title: 'Create Story 3' })

      // Before loadEarlier, `second` has no prior user message so its turnId is `'start'`.
      const tailOnly = toChatFeed(history([second], 5), viewer)
      const [secondBefore] = only(tailOnly, 'action')
      expect(secondBefore.turnId).toBe('start')

      // Viewer explicitly collapses `second`.
      const disclosure = new DisclosureStore()
      const keys = cardShownKeys(secondBefore.actionId)
      toggleCardExpanded(disclosure, keys, true)
      expect(isCardExpanded({ has: disclosure.isOpen }, keys, true)).toBe(false)

      // Prepending user messages groups `first` and `second` in the first turn and `nextTurn` in the second.
      const full = toChatFeed(history([user('draft tickets'), first, second, user('one more'), nextTurn]), viewer, tailOnly)
      const cards = only(full, 'action')
      expect(cards.map(({ turnId }) => turnId)).toEqual(['0', '0', '3'])
      // Explicit collapse on `second` holds even after its default flips to false.
      expect(isCardExpanded({ has: disclosure.isOpen }, keys, false)).toBe(false)
    })
  })
})
