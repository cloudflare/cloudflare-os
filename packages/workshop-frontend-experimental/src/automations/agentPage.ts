import type { Agent, AgentRun } from './agents'

/**
 * The runs of an agent that want the user, most recent first: each waiting on them, and its latest
 * run where that failed. What a page lists apart, above the rest.
 */
export const runsWanting = (agent: Pick<Agent, 'runs' | 'failed'>): AgentRun[] => {
  const latest = agent.runs[0]
  return agent.runs.filter((run) => run.status === 'waiting' || (run === latest && agent.failed && run.status === 'failed'))
}

/** The runs of an agent at work now, most recent first. */
export const runsWorking = (runs: readonly AgentRun[]): AgentRun[] => runs.filter(({ status }) => status === 'running')
