import { describe, expect, it } from 'vitest'
import { withAgentRuns } from './agentRuns'

describe('withAgentRuns', () => {
  it('adds what is new after what is known, each once', () => {
    expect(withAgentRuns(['w:1'], ['w:2', 'w:1', 'w:2', 'v:1'])).toEqual(['w:1', 'w:2', 'v:1'])
  })

  it('is what was known itself where nothing is new, so that nothing is written', () => {
    const known = ['w:1', 'w:2']
    expect(withAgentRuns(known, ['w:2'])).toBe(known)
    expect(withAgentRuns(known, [])).toBe(known)
  })

  it('drops the oldest past what it keeps', () => {
    expect(withAgentRuns(['w:1', 'w:2', 'w:3'], ['w:4', 'w:5'], 3)).toEqual(['w:3', 'w:4', 'w:5'])
  })
})
