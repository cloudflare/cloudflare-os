import { describe, expect, it } from 'vitest'
import type { AgentRun } from './agents'
import { runsWanting, runsWorking } from './agentPage'

const at = (daysBack: number, hour = 9) => new Date(2026, 11, 12 - daysBack, hour)
const run = (chatId: number, started: Date, status: AgentRun['status'] = 'done'): AgentRun => ({ chatId, title: `Run ${chatId}`, started, lastActive: started, status })

describe('runsWanting', () => {
  it('lists the runs waiting on the user, and the latest where it failed', () => {
    const runs = [run(4, at(0), 'failed'), run(3, at(0), 'waiting'), run(2, at(1), 'failed'), run(1, at(2), 'waiting')]
    expect(runsWanting({ runs, failed: true }).map(({ chatId }) => chatId)).toEqual([4, 3, 1])
    expect(runsWanting({ runs: runs.slice(1), failed: false }).map(({ chatId }) => chatId)).toEqual([3, 1])
  })
})

describe('runsWorking', () => {
  it('lists the runs at work', () => {
    expect(runsWorking([run(2, at(0), 'running'), run(1, at(0))]).map(({ chatId }) => chatId)).toEqual([2])
  })
})
