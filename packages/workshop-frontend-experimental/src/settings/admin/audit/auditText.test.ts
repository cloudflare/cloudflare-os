import { describe, expect, it } from 'vitest'
import { ADMIN_ACCESS_ERROR_CODES, UNRESOLVED_GATEKEEPER_TARGET, type AdminAuditRecord } from '@gadgets/workshop-shared/api'
import { accessLimits, agentOf, changeName, excerptLabel, layOut, mayOverflow, openedForName, recordSaid, viaSaid } from './auditText'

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

describe('accessLimits', () => {
  it('says nothing while nothing limits the levels', () => {
    expect(accessLimits({ chosen: 'content', effective: 'content', max: 'content' })).toEqual([])
  })

  it('says Content cannot be chosen while the maximum is below it', () => {
    expect(accessLimits({ chosen: 'metadata', effective: 'metadata', max: 'metadata' })).toEqual([
      'Content cannot be chosen here: only this deployment’s ADMIN_WORKSPACE_ACCESS_MAX can allow it.',
    ])
  })

  it('says the maximum allows none, and how to make the level it holds down the admins’ own', () => {
    const limits = accessLimits({ chosen: 'metadata', effective: 'off', max: 'off' })
    expect(limits).toHaveLength(2)
    expect(limits[0]).toContain('allows no inspection')
    expect(limits[1]).toBe('The level set here is Metadata, which that maximum limits to Off. Set Off here, so that a higher maximum does not raise it.')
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

  it('is the workspace a write an agent asked for came from', () => {
    expect(agentOf({ ...base, kind: 'write', method: 'stopAgent', args: {}, agent })).toEqual(agent)
  })

  it('is none for one an admin made, and for a read, which never names an agent', () => {
    expect(agentOf({ ...base, via: 'api', kind: 'write', method: 'stopAgent', args: {} })).toBeUndefined()
    const read = { ...base, kind: 'workspace', method: 'describe', args: {}, access: 'metadata', agent } as unknown as AdminAuditRecord
    expect(agentOf(read)).toBeUndefined()
  })
})

// What is said of a record the API's types do not have: one a newer backend stored.
const newer = (record: object) => recordSaid(record as AdminAuditRecord)

describe('recordSaid', () => {
  const made = { at: new Date(0), sessionId: 's', via: 'api' } as const
  const roadmap = { workspaceId: 'ws-roadmap', workspaceOwner: 'margaret@example.com', workspaceTitle: 'Roadmap' }
  const setting = { ...made, kind: 'setting', admin: 'ada@example.com' } as const
  const call = {
    ...made, ...roadmap, kind: 'workspace', admin: 'grace@example.com', args: {}, reason: 'Their agent stopped answering',
    requested: 'metadata', access: 'metadata', exposed: 'metadata',
  } as const
  const account = { ...made, kind: 'user', admin: 'grace@example.com', userId: 'margaret@example.com', args: {}, reason: 'Can’t sign in', access: 'metadata' } as const
  const write = { ...made, ...roadmap, kind: 'write', admin: 'ada@example.com', args: {}, reason: 'Its agent loops' } as const
  const step = { ...made, ...roadmap, kind: 'grant', admin: 'ada@example.com', reason: 'Their export keeps failing', requestId: 'req-1', requestedBy: 'grace@example.com' } as const

  it('says what a setter changed, and the value it set where the record holds that one value', () => {
    expect(recordSaid({ ...setting, method: 'setInstanceInstructions', changes: [{ setting: 'instanceInstructions', before: '', after: 'Prefer metric units.' }] }))
      .toBe('ada@example.com changed the agent instructions')
    expect(recordSaid({ ...setting, method: 'setSignupsEnabled', changes: [{ setting: 'signupsEnabled', before: 'true', after: 'false' }] }))
      .toBe('ada@example.com turned off new sign-ups')
    expect(recordSaid({ ...setting, method: 'setGatewayModelMode', changes: [{ setting: 'modelModes', key: 'openai/gpt-5', after: 'disabled' }] }))
      .toBe('ada@example.com disabled a model')
  })

  it('says a setter without the value where the record does not say it', () => {
    // A model put back to its default mode has no value after, and the default is not recorded.
    expect(recordSaid({ ...setting, method: 'setGatewayModelMode', changes: [{ setting: 'modelModes', key: 'openai/gpt-5', before: 'disabled' }] }))
      .toBe('ada@example.com changed how a model is offered')
    expect(recordSaid({ ...setting, method: 'setSignupsEnabled', changes: [{ setting: 'signupsEnabled', after: 'false' }, { setting: 'siteName', after: 'ACME' }] }))
      .toBe('ada@example.com turned new sign-ups on or off')
  })

  it('says a call into a workspace over its title', () => {
    expect(recordSaid({ ...call, method: 'inspectWorkspace' })).toBe('grace@example.com opened Roadmap')
    expect(recordSaid({ ...call, method: 'listChats' })).toBe('grace@example.com listed the chats of Roadmap')
    expect(recordSaid({ ...call, method: 'listChats', workspaceTitle: '' })).toBe('grace@example.com listed the chats of an untitled workspace')
  })

  it('says a content read as read only where it exposed content', () => {
    const read = { ...call, method: 'getChat', requested: 'content', access: 'content', grantId: 'grant-1' } as const
    expect(recordSaid({ ...read, exposed: 'content' })).toBe('grace@example.com read a chat in Roadmap')
    // As of a chat that does not exist: the read failed, and exposed nothing.
    expect(recordSaid(read)).toBe('grace@example.com tried to read a chat in Roadmap')
  })

  it('says a call into an account by whose it is', () => {
    expect(recordSaid({ ...account, method: 'inspectUser' })).toBe('grace@example.com opened margaret@example.com’s account')
    expect(recordSaid({ ...account, method: 'listConnectedAccounts' })).toBe('grace@example.com listed margaret@example.com’s connected accounts')
  })

  it('says a refused call as refused', () => {
    expect(recordSaid({ ...call, method: 'getChat', refused: ADMIN_ACCESS_ERROR_CODES.grantRequired }))
      .toBe('grace@example.com was refused reading a chat in Roadmap')
    expect(recordSaid({ ...account, method: 'inspectUser', access: 'off', refused: ADMIN_ACCESS_ERROR_CODES.accessOff }))
      .toBe('grace@example.com was refused opening margaret@example.com’s account')
  })

  it('says a write to a workspace', () => {
    expect(recordSaid({ ...write, method: 'stopAgent', args: { chatId: 4 } })).toBe('ada@example.com asked a chat’s agent to stop in Roadmap')
    expect(recordSaid({ ...write, method: 'restartWorkspace' })).toBe('ada@example.com asked for a restart of Roadmap')
  })

  it('says each step of a content request, and whose request a decision is on', () => {
    expect(recordSaid({ ...step, admin: 'grace@example.com', method: 'requestContentAccess' }))
      .toBe('grace@example.com asked to read the content of Roadmap')
    expect(recordSaid({ ...step, method: 'approveContentAccess', grantId: 'grant-1' }))
      .toBe('ada@example.com approved grace@example.com’s request to read the content of Roadmap')
    expect(recordSaid({ ...step, method: 'denyContentAccess' }))
      .toBe('ada@example.com denied grace@example.com’s request to read the content of Roadmap')
    expect(recordSaid({ ...step, method: 'endWorkspaceGrant', grantId: 'grant-1', endReason: 'The export works again' }))
      .toBe('ada@example.com ended a grant to read the content of Roadmap')
  })

  it('says a requester’s own approval as their own, and their own denial as a withdrawal', () => {
    const own = { ...step, admin: 'grace@example.com' } as const
    expect(recordSaid({ ...own, method: 'approveContentAccess', grantId: 'grant-1' }))
      .toBe('grace@example.com approved their own request to read the content of Roadmap')
    expect(recordSaid({ ...own, method: 'denyContentAccess' }))
      .toBe('grace@example.com withdrew their own request to read the content of Roadmap')
  })

  it('says a call through the admin connection of an agent of the admin’s', () => {
    expect(recordSaid({ ...write, via: 'gatekeeper', method: 'stopAgent', args: { chatId: 4 }, agent: { workspaceId: 'ws-triage' } }))
      .toBe('An agent of ada@example.com’s asked a chat’s agent to stop in Roadmap')
    expect(recordSaid({ ...account, via: 'gatekeeper', method: 'describe' }))
      .toBe('An agent of grace@example.com’s read margaret@example.com’s account details')
  })

  it('names no one for an inspection refused before the id an agent gave was resolved', () => {
    const refused = { via: 'gatekeeper', access: 'off', refused: ADMIN_ACCESS_ERROR_CODES.accessOff } as const
    expect(recordSaid({ ...account, ...refused, method: 'inspectUser', userId: UNRESOLVED_GATEKEEPER_TARGET }))
      .toBe('An agent of grace@example.com’s was refused opening someone’s account')
    expect(recordSaid({ ...call, ...refused, method: 'inspectWorkspace', workspaceId: UNRESOLVED_GATEKEEPER_TARGET, workspaceTitle: '' }))
      .toBe('An agent of grace@example.com’s was refused opening a workspace')
  })

  it('names a method it has no words for, as a newer backend may record one', () => {
    expect(newer({ ...call, method: 'exportChats' })).toBe('grace@example.com called exportChats on Roadmap')
    expect(newer({ ...call, method: 'exportChats', refused: 'ADMIN_ACCESS_OFF' })).toBe('grace@example.com was refused calling exportChats on Roadmap')
    expect(newer({ ...account, method: 'listDevices' })).toBe('grace@example.com called listDevices on margaret@example.com’s account')
    expect(newer({ ...write, method: 'archiveWorkspace' })).toBe('ada@example.com called archiveWorkspace on Roadmap')
    expect(newer({ ...step, method: 'extendWorkspaceGrant' })).toBe('ada@example.com called extendWorkspaceGrant on Roadmap')
    // A name every object answers to is no table's entry.
    expect(newer({ ...setting, method: 'constructor', changes: [] })).toBe('ada@example.com called constructor')
    expect(newer({ ...setting, kind: 'report', method: 'closeReport' })).toBe('ada@example.com called closeReport')
  })
})

describe('viaSaid', () => {
  const read = { at: new Date(0), sessionId: 's', kind: 'user', admin: 'ada', userId: 'linus', method: 'describe', args: {}, reason: 'Weekly check', access: 'metadata' } as const

  it('is how a call came, where that is not the API and the sentence does not say it', () => {
    expect(viaSaid({ ...read, via: 'cli' })).toBe('CLI')
    expect(viaSaid({ ...read, via: 'api' })).toBeUndefined()
    expect(viaSaid({ ...read, via: 'gatekeeper' })).toBeUndefined()
  })
})
