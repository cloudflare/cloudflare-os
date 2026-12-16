import { describe, expect, it } from 'vitest'
import { accessGiven, accessRows } from './agentAccessRows'
import type { AgentAccessChoice } from './SetUpAgentDialog'

const CHOICES: AgentAccessChoice[] = [
  { id: 7, title: 'Tip jar', kind: 'app', name: 'GADGET', given: true },
  { id: 3, title: 'cloudflare/gadgets', name: 'GITHUB', given: true },
  { id: 9, title: 'Team calendar', name: 'GOOGLE' },
]

// Refuses a name another has, and one with a space in it.
const nameProblem = (name: string, taken: readonly string[]) =>
  taken.includes(name) ? `It already has env.${name}.` : name.includes(' ') ? 'Not a name.' : undefined

describe('accessRows', () => {
  it('starts with what each choice says: given or left out, under its own name', () => {
    expect(accessRows(CHOICES, {}, nameProblem).map(({ id, given, name, problem }) => [id, given, name, problem])).toEqual([
      [7, true, 'GADGET', undefined],
      [3, true, 'GITHUB', undefined],
      [9, false, 'GOOGLE', undefined],
    ])
  })

  it('lays what was switched and typed over it', () => {
    const rows = accessRows(CHOICES, { 7: { given: false }, 9: { given: true, name: 'CALENDAR' } }, nameProblem)
    expect(rows.map(({ id, given, name }) => [id, given, name])).toEqual([[7, false, 'GADGET'], [3, true, 'GITHUB'], [9, true, 'CALENDAR']])
  })

  it('says why a name cannot be one, on each of two given things that share it', () => {
    const rows = accessRows(CHOICES, { 3: { name: 'GADGET' } }, nameProblem)
    expect(rows.map(({ problem }) => problem)).toEqual(['It already has env.GADGET.', 'It already has env.GADGET.', undefined])
    expect(accessRows(CHOICES, { 3: { name: 'my repo' } }, nameProblem)[1].problem).toBe('Not a name.')
  })

  it('finds nothing wrong with the name of one left out, which another may then take', () => {
    const rows = accessRows(CHOICES, { 7: { given: false }, 3: { name: ' GADGET ' } }, nameProblem)
    expect(rows.map(({ problem }) => problem)).toEqual([undefined, undefined, undefined])
  })
})

describe('accessGiven', () => {
  it('is each one given, by its name without the spaces around it', () => {
    const rows = accessRows(CHOICES, { 7: { given: false }, 9: { given: true, name: ' CALENDAR ' } }, nameProblem)
    expect(accessGiven(rows)).toEqual([{ id: 3, name: 'GITHUB' }, { id: 9, name: 'CALENDAR' }])
    expect(accessGiven(accessRows(CHOICES, { 7: { given: false }, 3: { given: false } }, nameProblem))).toEqual([])
  })
})
