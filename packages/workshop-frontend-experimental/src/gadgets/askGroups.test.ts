import { describe, expect, it } from 'vitest'
import type { ActionLogEntry } from '@gadgets/workshop-shared/api'
import { agentsOf, askDetail, askerOf, askGroups, askTitle, isAskOf, targetsOf, type Ask } from './askGroups'

const NOW = new Date('2026-11-17T15:00:00Z')

const ask = (id: number, change: Partial<Ask> = {}, description: Partial<Ask['description']> = {}): Ask => ({
  id,
  type: 'action',
  state: 'pending',
  gatekeeperId: 3,
  from: 'gadget',
  gadgetId: 7,
  resourceTitle: 'Q3 notes',
  createdAt: NOW,
  ...change,
  description: {
    title: `Append line ${id}`,
    description: 'Adds a line at the end.',
    implementsRevert: false,
    autoApprovable: true,
    actionKind: { tag: 'append', label: 'Append to document' },
    ...description,
  },
})

/** The workspace has said it has read no restricted data. */
const open = { restricted: false }

describe('isAskOf', () => {
  const scope = { gadgetId: 7, agents: new Map([[12, 'Researcher']]) }
  const shownFrom = { ...scope, chat: { chatId: 5, targets: targetsOf([{ target: 3 }, { target: 9 }]) } }

  it('is what its code or its hooks asked outside any chat, whatever connection it went through', () => {
    expect(isAskOf(ask(1), scope)).toBe(true)
    expect(isAskOf(ask(2, { from: 'hook', gatekeeperId: 4 }), scope)).toBe(true)
    // Another gadget's, though it shares the connection; and one that names no gadget.
    expect(isAskOf(ask(3, { gadgetId: 8 }), scope)).toBe(false)
    expect(isAskOf(ask(4, { gadgetId: undefined }), scope)).toBe(false)
  })

  it('is what the agents it started ask, through whatever they were given', () => {
    expect(isAskOf(ask(1, { from: 'agent', gadgetId: undefined, chatId: 12, gatekeeperId: 40 }), scope)).toBe(true)
  })

  it('leaves a chat’s to the chat, unless it is the one it is shown from, out of sight', () => {
    expect(isAskOf(ask(1, { chatId: 5 }), scope)).toBe(false)
    expect(isAskOf(ask(1, { chatId: 5 }), shownFrom)).toBe(true)
    // The chat's agent, through the gadget's connection or not.
    expect(isAskOf(ask(2, { from: 'agent', gadgetId: undefined, chatId: 5 }), shownFrom)).toBe(true)
    expect(isAskOf(ask(3, { from: 'agent', gadgetId: undefined, chatId: 5, gatekeeperId: 4 }), shownFrom)).toBe(false)
  })

  it('is only what still waits, and never an observation or a hook', () => {
    expect(isAskOf(ask(1, { state: 'approved' }), scope)).toBe(false)
    const observation = { id: 1, type: 'observation', state: 'approved', gatekeeperId: 3, from: 'gadget', gadgetId: 7, resourceTitle: '', createdAt: NOW, description: { title: 'Read' } } as ActionLogEntry
    expect(isAskOf(observation, scope)).toBe(false)
  })
})

describe('agentsOf', () => {
  it('is the chats of the agents the gadget started, named as their spawner was', () => {
    const chats = [{ id: 1 }, { id: 2, spawnerName: 'Researcher', spawnedByGadgetId: 7 }, { id: 3, spawnerName: 'Other', spawnedByGadgetId: 8 }]
    expect(agentsOf(chats, 7)).toEqual(new Map([[2, 'Researcher']]))
  })
})

describe('askGroups', () => {
  it('puts one kind through one connection together, where its first was asked', () => {
    const groups = askGroups([ask(4), ask(2, { gatekeeperId: 5 }), ask(1)], open)
    expect(groups.map(({ key, asks }) => [key, asks.map(({ id }) => id)])).toEqual([
      ['3:append', [1, 4]],
      ['5:append', [2]],
    ])
    expect(groups[0].allowable).toEqual({ tag: 'append', label: 'Append to document' })
  })

  it('asks a creation, or one with no kind, on its own', () => {
    const groups = askGroups([ask(1, { creation: true }), ask(2, { creation: true }), ask(3, {}, { actionKind: undefined, autoApprovable: false }), ask(4, {}, { actionKind: undefined, autoApprovable: false })], open)
    expect(groups.map(({ key }) => key)).toEqual(['action:1', 'action:2', 'action:3', 'action:4'])
    expect(groups.map(({ creation }) => creation)).toEqual([true, true, undefined, undefined])
    expect(groups[2].allowable).toBeUndefined()
  })

  it('asks each on its own once the workspace read restricted data, to be read and decided by itself', () => {
    const groups = askGroups([ask(2), ask(1)], { restricted: true })
    expect(groups.map(({ key, asks }) => [key, asks.map(({ id }) => id)])).toEqual([
      ['action:1', [1]],
      ['action:2', [2]],
    ])
  })

  it('asks each on its own, and allows none for good, until the workspace says whether it read restricted data', () => {
    const groups = askGroups([ask(2), ask(1)], { restricted: undefined })
    expect(groups.map(({ key }) => key)).toEqual(['action:1', 'action:2'])
    expect(groups.every(({ allowable }) => allowable === undefined)).toBe(true)
  })

  it('allows a kind for good only where every one of it may be, and never once the workspace read restricted data', () => {
    expect(askGroups([ask(1), ask(2, {}, { autoApprovable: false })], open)[0].allowable).toBeUndefined()
    expect(askGroups([ask(1)], { restricted: true })[0].allowable).toBeUndefined()
  })
})

describe('askTitle and askDetail', () => {
  it('names it by its kind, else by what the one is', () => {
    expect(askTitle(askGroups([ask(1)], open)[0])).toBe('Append to document')
    expect(askTitle(askGroups([ask(1, {}, { actionKind: undefined })], open)[0])).toBe('Append line 1')
  })

  it('says where and how many, and when only once that was a while ago', () => {
    const [group] = askGroups([ask(1), ask(2)], open)
    expect(askDetail(group, new Map(), NOW)).toBe('Q3 notes · 2 changes')
    const [earlier] = askGroups([ask(1, { createdAt: new Date('2026-11-17T12:00:00Z') })], open)
    expect(askDetail(earlier, new Map(), NOW)).toBe('Q3 notes · asked 3 hours ago')
    const [lastWeek] = askGroups([ask(1, { resourceTitle: '', createdAt: new Date('2026-11-13T12:00:00Z') })], open)
    expect(askDetail(lastWeek, new Map(), NOW)).toBe('Asked Friday')
  })

  it('says which of its agents asks', () => {
    const [group] = askGroups([ask(1, { chatId: 12 })], open)
    expect(askDetail(group, new Map([[12, 'Researcher']]), NOW)).toBe('From Researcher · Q3 notes')
    expect(askDetail(group, new Map([[12, undefined]]), NOW)).toBe('From its agent · Q3 notes')
  })
})

describe('askerOf', () => {
  it('names the agent where one named agent asks it all, and nobody otherwise', () => {
    const agents = new Map([[12, 'Researcher'], [13, 'Triage'], [14, undefined]])
    expect(askerOf([ask(1, { chatId: 12 }), ask(2, { chatId: 12 })], agents)).toBe('Researcher')
    expect(askerOf([ask(1, { chatId: 12 }), ask(2, { chatId: 13 })], agents)).toBeUndefined()
    expect(askerOf([ask(1, { chatId: 12 }), ask(2)], agents)).toBeUndefined()
    expect(askerOf([ask(1, { chatId: 14 })], agents)).toBeUndefined()
  })
})
