import { useSyncExternalStore } from 'react'
import type { GadgetLook } from '@/prefs/preferenceFields'

export type LiveAgentRunStatus = 'working' | 'waiting' | 'done' | 'stopped'

/** A live or recently finished background agent run shown across the prototype surfaces. */
export type LiveAgentRun = {
  id: string
  agentName: string
  gadgetTitle: string
  gadgetLook?: GadgetLook
  workspaceTitle: string
  status: LiveAgentRunStatus
  activity: string
  startedAt: number
}

const SAMPLE_TEMPLATES: Omit<LiveAgentRun, 'id' | 'startedAt'>[] = [
  {
    agentName: 'Inbox Drafter',
    gadgetTitle: 'Daily Standup',
    gadgetLook: { icon: 'calendar', color: 'blue' },
    workspaceTitle: 'Personal',
    status: 'working',
    activity: 'Drafting reply to Sarah on Q2 priorities',
  },
  {
    agentName: 'Hourly Learner',
    gadgetTitle: 'Expense Tracker',
    gadgetLook: { icon: 'coins', color: 'green' },
    workspaceTitle: 'Personal',
    status: 'working',
    activity: 'Categorizing 14 new receipts from email',
  },
  {
    agentName: 'Release Announcer',
    gadgetTitle: 'Launch Checklist',
    gadgetLook: { icon: 'rocket', color: 'orange' },
    workspaceTitle: 'Product Launch',
    status: 'waiting',
    activity: 'Ready to post v2 changelog to #launch',
  },
  {
    agentName: 'On-call Triager',
    gadgetTitle: 'Incident Triage',
    gadgetLook: { icon: 'shield', color: 'rose' },
    workspaceTitle: 'Engineering Ops',
    status: 'working',
    activity: 'Correlating error spike across 3 workers',
  },
  {
    agentName: 'Token Auditor',
    gadgetTitle: 'Token Explorer',
    gadgetLook: { icon: 'palette', color: 'purple' },
    workspaceTitle: 'Design System',
    status: 'working',
    activity: 'Checking dark-mode contrast ratios',
  },
]

let nextId = 1
const makeRun = (template: Omit<LiveAgentRun, 'id' | 'startedAt'>, offsetMs = 0): LiveAgentRun => ({
  ...template,
  id: `sim-${nextId++}`,
  startedAt: Date.now() - offsetMs,
})

// Start with 3 active runs so all prototype surfaces are immediately alive on load.
let runs: LiveAgentRun[] = [
  makeRun(SAMPLE_TEMPLATES[0], 18_000),
  makeRun(SAMPLE_TEMPLATES[1], 42_000),
  makeRun(SAMPLE_TEMPLATES[2], 65_000),
]

const listeners = new Set<() => void>()
const emit = () => {
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const getSnapshot = () => runs

/** Spawns a burst of 5 simulated agent runs across the demo gadgets (like clicking a gadget action). */
export const simulateAgentBurst = () => {
  const fresh = SAMPLE_TEMPLATES.map((template, index) => makeRun(template, index * 2_000))
  runs = [...fresh, ...runs.filter((run) => run.status === 'working' || run.status === 'waiting')].slice(0, 12)
  emit()
}

/** Stops a running or waiting simulated agent run. */
export const stopSimulatedRun = (id: string) => {
  runs = runs.map((run) => (run.id === id ? { ...run, status: 'stopped', activity: 'Stopped by you' } : run))
  emit()
}

/** Approves a waiting simulated agent run, marking it done. */
export const approveSimulatedRun = (id: string) => {
  runs = runs.map((run) => (run.id === id ? { ...run, status: 'done', activity: 'Approved and completed' } : run))
  emit()
}

/** Stops all active simulated runs. */
export const stopAllSimulatedRuns = () => {
  runs = runs.map((run) =>
    run.status === 'working' || run.status === 'waiting'
      ? { ...run, status: 'stopped', activity: 'Stopped by you' }
      : run,
  )
  emit()
}

/** Clears finished/stopped runs from the list. */
export const clearFinishedSimulatedRuns = () => {
  runs = runs.filter((run) => run.status === 'working' || run.status === 'waiting')
  emit()
}

/** Live list of simulated background agent runs shared across sidebar, home, and gadget header. */
export const useSimulatedAgentRuns = () => {
  const list = useSyncExternalStore(subscribe, getSnapshot)
  return {
    runs: list,
    simulateBurst: simulateAgentBurst,
    stopRun: stopSimulatedRun,
    approveRun: approveSimulatedRun,
    stopAll: stopAllSimulatedRuns,
    clearFinished: clearFinishedSimulatedRuns,
  }
}
