import { describe, expect, it } from 'vitest'
import { agentsOf, type Agent, type AgentRun } from './agents'
import { EXAMPLE_AGENT_CHATS, EXAMPLE_AGENT_SETUPS, EXAMPLE_NOW, EXAMPLE_SIGNALS } from './exampleAgents'
import { crewOf, crewWords, liveRunOf, type RunChat } from './gadgetCrew'

const AGENTS = agentsOf(EXAMPLE_AGENT_CHATS, EXAMPLE_SIGNALS, EXAMPLE_AGENT_SETUPS)
const INBOX = 7
const CHANGELOG = 8
const FORECAST = 10

const runOf = (chatId: number, status: AgentRun['status']): AgentRun => ({ chatId, title: `Run ${chatId}`, started: EXAMPLE_NOW, lastActive: EXAMPLE_NOW, status })

describe('crewOf', () => {
  it('is the agents a gadget starts, in the order they were made, each as it stands and with the run that is so', () => {
    expect(crewOf(AGENTS, INBOX).map(({ name, state, run }) => [name, state, run?.chatId])).toEqual([
      ['Inbox helper', 'waiting', 101],
      ['Ticket summarizer', 'working', 301],
    ])
  })

  it('says an agent whose latest run failed has failed, of that run, and one that has not run rests with none', () => {
    expect(crewOf(AGENTS, CHANGELOG).map(({ name, state, run }) => [name, state, run?.chatId])).toEqual([['Release notes', 'failed', 201]])
    expect(crewOf(AGENTS, FORECAST).map(({ name, state, run }) => [name, state, run])).toEqual([['Forecast checker', 'resting', undefined]])
  })

  it('has waiting on a person over a run at work, and is empty for a gadget that starts none', () => {
    const both: Agent = { key: '5', setUp: true, spawnerId: 5, name: 'Both', gadgets: [{ id: INBOX, title: 'Inbox', bindingName: 'BOTH' }], runs: [runOf(3, 'running'), runOf(2, 'waiting')], waiting: 1, running: 1, failed: false }
    expect(crewOf([both], INBOX)).toMatchObject([{ state: 'waiting', run: { chatId: 2 } }])
    expect(crewOf([both], 99)).toEqual([])
  })
})

const words = (gadgetId: number) => crewOf(AGENTS, gadgetId).map((member) => crewWords(member, EXAMPLE_NOW))
const untitled = (status: AgentRun['status']): AgentRun => ({ chatId: 1, title: '', started: EXAMPLE_NOW, lastActive: EXAMPLE_NOW, status })

describe('crewWords', () => {

  it('says what a run that waits or works is called, and when one that failed or is done last ran', () => {
    expect(words(INBOX)).toEqual(['Waiting on you · Reply to “Invoice 4471 overdue”', 'Summarize PLAT-2291'])
    expect(words(CHANGELOG)).toEqual(['Failed 20 hours ago'])
    expect(words(FORECAST)).toEqual(['Hasn’t run yet'])
    expect(crewWords({ state: 'resting', run: { chatId: 1, title: 'Done', started: EXAMPLE_NOW, lastActive: new Date(EXAMPLE_NOW.getTime() - 5 * 60_000), status: 'done' } }, EXAMPLE_NOW)).toBe('Ran 5 min ago')
  })

  it('still says how a run stands before it has a title', () => {
    expect(crewWords({ state: 'waiting', run: untitled('waiting') })).toBe('Waiting on you')
    expect(crewWords({ state: 'working', run: untitled('running') })).toBe('Working')
  })
})

type Ready = Extract<RunChat, { status: 'ready' }>
const chat = (activity: string | undefined, work: Ready['work']): RunChat => ({ status: 'ready', activity, work })
const call = (key: string, label: string) => ({ type: 'call', key, label }) as const
const THOUGHT = { type: 'thinking' } as const
const REPLY = { type: 'writing' } as const

describe('liveRunOf', () => {

  it('is nothing for a chat not read yet, or one whose agent is not at work', () => {
    expect(liveRunOf({ status: 'loading' })).toBeUndefined()
    expect(liveRunOf(chat(undefined, [call('a', 'Read the email')]))).toBeUndefined()
  })

  it('says what the run is doing in the chat’s words, and the last three steps it took, not what it thought or wrote', () => {
    const work = [call('a', 'Read the email'), THOUGHT, call('b', 'Searched Gmail'), call('c', 'Read the thread'), { type: 'observation', key: 'd', label: 'Looked at the app' } as const, REPLY]
    expect(liveRunOf(chat('Typing', work))).toEqual({
      words: 'Typing',
      steps: [{ key: 'b', label: 'Searched Gmail' }, { key: 'c', label: 'Read the thread' }, { key: 'd', label: 'Looked at the app' }],
    })
  })

  it('gives back what it said before while that is still so, and something new once a step or the words change', () => {
    const was = liveRunOf(chat('Reading', [call('a', 'Reading file…')]))!
    expect(liveRunOf(chat('Reading', [call('a', 'Reading file…'), REPLY]), was)).toBe(was)
    expect(liveRunOf(chat('Reading', [call('a', 'Read src/worker.ts')]), was)).not.toBe(was)
    expect(liveRunOf(chat('Typing', [call('a', 'Reading file…')]), was)).not.toBe(was)
  })
})
