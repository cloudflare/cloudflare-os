import { describe, expect, it } from 'vitest'
import type { AdminAuditRecord } from '@gadgets/workshop-shared/api'
import { accessHelp, agentOf, changeName, excerptLabel, layOut, mayOverflow, openedForName } from './auditText'

describe('changeName', () => {
  it('is the setting, with the entry changed where it has one', () => {
    expect(changeName({ setting: 'siteName' })).toBe('siteName')
    expect(changeName({ setting: 'formats', key: 'bp-doc' })).toBe('formats · bp-doc')
  })

  it('is a change of order for a list of entries changed with no key, and for an order itself', () => {
    expect(changeName({ setting: 'formats' })).toBe('Order of formats')
    expect(changeName({ setting: 'addedModels' })).toBe('Order of added models')
    expect(changeName({ setting: 'providerOrder' })).toBe('Order of providers')
    expect(changeName({ setting: 'modelOrder', key: 'openai' })).toBe('Order of models · openai')
  })
})

describe('excerptLabel', () => {
  it('counts characters from one, and says where a side has no length', () => {
    expect(excerptLabel({ offset: 1199, beforeLength: 4000, afterLength: 4120 }))
      .toBe('Excerpt from character 1,200 · 4,000 → 4,120 characters')
    expect(excerptLabel({ offset: 0, afterLength: 12 })).toBe('Excerpt from character 1 · — → 12 characters')
  })
})

describe('layOut', () => {
  it('lays out compact JSON one field to a line', () => {
    expect(layOut('{"a":1,"b":[2]}')).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}')
  })

  it('leaves text, JSON as an admin spaced it, and values that are not objects as they are', () => {
    expect(layOut('Hello')).toBe('Hello')
    expect(layOut('{ "a": 1 }')).toBe('{ "a": 1 }')
    expect(layOut('42')).toBe('42')
    expect(layOut('null')).toBe('null')
  })
})

describe('mayOverflow', () => {
  it('is for a value long in characters or in lines', () => {
    expect(mayOverflow('short')).toBe(false)
    expect(mayOverflow('x'.repeat(481))).toBe(true)
    expect(mayOverflow('1\n2\n3\n4\n5\n6\n7')).toBe(true)
  })
})

describe('accessHelp', () => {
  it('says only what the levels are while nothing limits them', () => {
    const help = accessHelp({ chosen: 'content', effective: 'content', max: 'content' })
    expect(help).toHaveLength(2)
    expect(help[1]).toContain('only under a live grant')
  })

  it('says Content cannot be chosen while the maximum is below it', () => {
    const help = accessHelp({ chosen: 'metadata', effective: 'metadata', max: 'metadata' })
    expect(help).toHaveLength(3)
    expect(help[2]).toBe('Content cannot be chosen here: only this deployment’s ADMIN_WORKSPACE_ACCESS_MAX can allow it.')
  })

  it('says the maximum allows none, and how to make the level it holds down the admins’ own', () => {
    const help = accessHelp({ chosen: 'metadata', effective: 'off', max: 'off' })
    expect(help).toHaveLength(4)
    expect(help[2]).toContain('allows no inspection')
    expect(help[3]).toBe('The level set here is Metadata, which that maximum limits to Off. Set Off here, so that a higher maximum does not raise it.')
  })
})

describe('openedForName', () => {
  it('names only a view opened for more than metadata', () => {
    expect(openedForName('content')).toBe('Content')
    expect(openedForName('metadata')).toBeUndefined()
    expect(openedForName(undefined)).toBeUndefined()
  })
})

describe('agentOf', () => {
  const base = { at: new Date(0), admin: 'ada', sessionId: 's', via: 'gatekeeper', workspaceId: 'ws-target', workspaceOwner: 'linus', workspaceTitle: 'Target', reason: 'Looping' } as const
  const agent = { workspaceId: 'ws-triage' }

  it('is the workspace a write or a grant step an agent asked for came from', () => {
    expect(agentOf({ ...base, kind: 'write', method: 'stopAgent', args: {}, agent })).toEqual(agent)
    expect(agentOf({ ...base, kind: 'grant', method: 'requestContentAccess', requestId: 'r', requestedBy: 'ada', agent })).toEqual(agent)
  })

  it('is none for one an admin made, and for a read, which never names an agent', () => {
    expect(agentOf({ ...base, via: 'api', kind: 'write', method: 'stopAgent', args: {} })).toBeUndefined()
    const read = { ...base, kind: 'workspace', method: 'describe', args: {}, access: 'metadata', agent } as unknown as AdminAuditRecord
    expect(agentOf(read)).toBeUndefined()
  })
})
