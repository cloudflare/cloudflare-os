import type { ChatSnapshot } from '@/chat/ChatSession'
import { activityWords, gadgetsOf, type Agent, type AgentRun } from './agents'

/** How one of a gadget's agents stands, as its gadget's header draws it. */
export type CrewState = 'working' | 'waiting' | 'failed' | 'resting'

/**
 * One of the agents a gadget starts, as the gadget's page says it: how it stands, and the run that
 * is so. One with a run waiting on a person waits, whatever else of it runs; else one with a run
 * at work works; else one whose latest run failed has failed; and any other rests.
 */
export type CrewMember = {
  /** The agent's key (`Agent.key`). */
  key: string
  name: string
  state: CrewState
  /** The run it is said of: the one waiting, the one at work, or its latest. None for one that has not run. */
  run?: AgentRun
}

const stateOf = (agent: Agent): CrewState =>
  agent.waiting > 0 ? 'waiting' : agent.running > 0 ? 'working' : agent.failed ? 'failed' : 'resting'

const RUN_OF: Record<CrewState, AgentRun['status'] | undefined> = { waiting: 'waiting', working: 'running', failed: undefined, resting: undefined }

/**
 * The agents `gadgetId` starts, among a workspace's, in the order they were made, which is the
 * order they keep in its header. A run is its agent's, not a gadget's, so an agent two gadgets
 * start is in both crews, whichever started the run.
 */
export const crewOf = (agents: readonly Agent[], gadgetId: number): CrewMember[] =>
  agents
    .filter((agent) => gadgetsOf(agent).some(({ id }) => id === gadgetId))
    .toSorted((a, b) => a.spawnerId - b.spawnerId)
    .map((agent) => {
      const state = stateOf(agent)
      const status = RUN_OF[state]
      return { key: agent.key, name: agent.name, state, run: (status && agent.runs.find((run) => run.status === status)) ?? agent.runs[0] }
    })

/**
 * How a member stands, in words, under its name: what its run is called while that is what
 * matters, and otherwise when it last ran. Only a run still to be titled says nothing of itself.
 */
export const crewWords = ({ state, run }: Pick<CrewMember, 'state' | 'run'>, now?: Date): string => {
  if (!run) return 'Hasn’t run yet'
  if (state === 'waiting') return run.title ? `Waiting on you · ${run.title}` : 'Waiting on you'
  if (state === 'working') return run.title || 'Working'
  return `${state === 'failed' ? 'Failed' : 'Ran'} ${activityWords(run.lastActive, now)}`
}

/** One step a run has taken, as a line: what it did, in the words its conversation has for it. */
type LiveStep = { key: string; label: string }

/**
 * A run at work, as far as its conversation says while it is watched: what it is doing now in the
 * chat's own words ("Reading your project"), and the last few steps it took.
 */
export type LiveRun = { words: string; steps: readonly LiveStep[] }

/** A chat (`ChatSnapshot`), as far as a run at work is read from it: what its agent is doing, and the work so far. */
export type RunChat =
  | { status: Exclude<ChatSnapshot['status'], 'ready'> }
  | { status: 'ready'; activity: string | undefined; work: readonly ({ type: 'call' | 'observation'; key: string; label: string } | { type: 'thinking' | 'writing' })[] }

// How many steps are shown of a run at work: the latest.
const STEPS_SHOWN = 3

/**
 * `chat` as a run at work, or nothing for one that is not: not read yet, or no longer working.
 * `was` is given back where it says the same, so that what shows it is not drawn again for every
 * word of a reply.
 */
export const liveRunOf = (chat: RunChat, was?: LiveRun): LiveRun | undefined => {
  if (chat.status !== 'ready' || chat.activity === undefined) return undefined
  const steps = chat.work.flatMap((entry) => (entry.type === 'call' || entry.type === 'observation' ? [{ key: entry.key, label: entry.label }] : [])).slice(-STEPS_SHOWN)
  const same = was && was.words === chat.activity && was.steps.length === steps.length &&
    was.steps.every((step, index) => step.key === steps[index].key && step.label === steps[index].label)
  return same ? was : { words: chat.activity, steps }
}
