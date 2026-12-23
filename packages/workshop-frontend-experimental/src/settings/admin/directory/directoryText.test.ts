import { describe, expect, it } from 'vitest'
import {
  createAdminAccessError,
  ADMIN_ACCESS_ERROR_CODES,
  type ActionLogEntry,
  type AdminAccessGrant,
  type AdminGatekeeperInfo,
  type AdminWorkspaceDiagnostics,
  type AiChatMetadata,
} from '@gadgets/workshop-shared/api'
import {
  accessName, accountWorkspaceFacts, activityFacts, chatMarks, connectionFacts, connectionTitle, dayOf, grantGiver, liveGrant, megabytes,
  openedFor, personFacts, targetLabel, vendorName, viewFailureOf, workspaceFacts, workspaceFigures,
} from './directoryText'

// Local times, as the days are counted by this device's calendar.
const NOW = new Date(2026, 11, 4, 12).getTime()
const HOUR = 3_600_000
const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month - 1, day, hour)

const ADA = { type: 'user' as const, id: 'ada@example.com', name: 'Ada Okafor' }
const VENDORS = [{ vendorId: 'google', displayName: 'Google' }, { vendorId: 'context', displayName: 'Context Library' }]

describe('dayOf', () => {
  it('says the day by this device’s calendar, and the date from a week on', () => {
    expect(dayOf(at(2026, 12, 4, 1), NOW)).toBe('today')
    // Late last night is yesterday, however few hours ago it was.
    expect(dayOf(at(2026, 12, 3, 23), NOW)).toBe('yesterday')
    expect(dayOf(at(2026, 12, 1), NOW)).toBe('3 days ago')
    expect(dayOf(at(2026, 11, 27), NOW)).toBe('Nov 27')
    expect(dayOf(at(2025, 8, 2), NOW)).toBe('Aug 2, 2025')
  })

  it('says today for a time ahead of this device’s clock', () => {
    expect(dayOf(at(2026, 12, 5, 1), NOW)).toBe('today')
  })
})

describe('megabytes', () => {
  it('says a size to one decimal place', () => {
    expect(megabytes(0)).toBe('0 MB')
    expect(megabytes(12_440_000)).toBe('12.4 MB')
    expect(megabytes(2_500_000_000)).toBe('2,500 MB')
  })
})

describe('targetLabel', () => {
  it('names a user by the name they were listed by, else by their id', () => {
    expect(targetLabel({ user: 'ada@example.com' }, 'Ada Okafor')).toBe('Ada Okafor')
    expect(targetLabel({ user: 'ada@example.com' }, undefined)).toBe('ada@example.com')
    expect(targetLabel({ user: 'gus' }, '')).toBe('gus')
  })

  it('never names a workspace by its id', () => {
    expect(targetLabel({ workspace: 'a'.repeat(64) }, 'Q3 planning')).toBe('Q3 planning')
    expect(targetLabel({ workspace: 'a'.repeat(64) }, '')).toBe('an untitled workspace')
    expect(targetLabel({ workspace: 'a'.repeat(64) }, undefined)).toBe('this workspace')
  })
})

describe('openedFor', () => {
  it('ends the reason as a sentence only where it does not end one itself', () => {
    expect(openedFor('Ticket 142')).toBe('Opened for: Ticket 142. Everything you open here is recorded in the audit log.')
    expect(openedFor('Why is the chart blank?')).toBe('Opened for: Why is the chart blank? Everything you open here is recorded in the audit log.')
  })
})

describe('personFacts', () => {
  it('says the id and what the directory knows of when', () => {
    expect(personFacts({ id: 'ada@example.com', name: 'Ada Okafor', isAdmin: true, lastLogin: at(2026, 12, 3), created: at(2025, 3, 3) }, NOW))
      .toEqual(['ada@example.com', 'Last signed in yesterday', 'Joined Mar 3, 2025'])
  })

  it('does not say an id twice, nor a time the directory does not have', () => {
    expect(personFacts({ id: 'gus', name: 'gus', isAdmin: false }, NOW)).toEqual([])
    expect(personFacts({ id: 'gus', name: '', isAdmin: false }, NOW)).toEqual([])
  })
})

describe('workspaceFacts', () => {
  it('says whose it is, by their id where the directory has no name, and when', () => {
    expect(workspaceFacts({ id: 'w', title: 'Q3', owner: { id: 'ada@example.com', name: 'Ada Okafor' }, lastActive: at(2026, 12, 4, 9) }, NOW)).toEqual(['Owned by Ada Okafor', 'Last active today'])
    expect(workspaceFacts({ id: 'w', title: 'Q3', owner: { id: 'gus', name: '' }, created: at(2026, 12, 2) }, NOW)).toEqual(['Owned by gus', 'Created 2 days ago'])
  })
})

describe('accountWorkspaceFacts', () => {
  it('says a workspace the user owns by its own times, and one with no activity as that', () => {
    expect(accountWorkspaceFacts({ id: 'w', title: 'Q3', created: at(2026, 12, 1), lastActive: at(2026, 12, 4, 8) }, NOW)).toEqual(['Created 3 days ago', 'Last active today'])
    expect(accountWorkspaceFacts({ id: 'w', title: '', created: at(2026, 12, 3) }, NOW)).toEqual(['Created yesterday', 'No activity yet'])
  })

  it('says one shared with the user by whose it is, what they may do in it and when they opened it', () => {
    expect(accountWorkspaceFacts({ id: 'w', title: 'Q3', owner: ADA, role: 'use', created: at(2026, 12, 1), lastActive: at(2026, 12, 3) }, NOW))
      .toEqual(['Owned by Ada Okafor', 'Can use gadgets', 'First opened 3 days ago', 'Last opened yesterday'])
    // A role recorded before roles were is one that edits.
    expect(accountWorkspaceFacts({ id: 'w', title: 'Q3', owner: ADA, created: at(2026, 12, 4, 9) }, NOW)).toEqual(['Owned by Ada Okafor', 'Can edit', 'First opened today'])
  })
})

const grant = (fields: Partial<AdminAccessGrant>): AdminAccessGrant => ({
  id: 'g', level: 'content', source: 'owner', scope: 'workspace', grantedBy: { id: 'ada-profile', name: 'Ada Okafor' },
  grantedAt: new Date(NOW - 10 * HOUR), expiresAt: new Date(NOW + 62 * HOUR), ...fields,
})

describe('liveGrant', () => {
  it('is none where no grant is listed, or each has run out or been ended', () => {
    expect(liveGrant([], NOW)).toBeUndefined()
    expect(liveGrant([grant({ expiresAt: new Date(NOW) })], NOW)).toBeUndefined()
    expect(liveGrant([grant({ revokedAt: new Date(NOW - HOUR) })], NOW)).toBeUndefined()
  })

  it('is the one that lasts longest of those still live', () => {
    const admins = grant({ id: 'admins', source: 'admins', expiresAt: new Date(NOW + 5 * HOUR) })
    const owner = grant({ id: 'owner' })
    expect(liveGrant([admins, owner], NOW)?.id).toBe('owner')
    expect(liveGrant([admins, grant({ id: 'ended', revokedAt: new Date(NOW) })], NOW)?.id).toBe('admins')
    // A grant listed as live when the workspace was described runs out while the page is open.
    expect(liveGrant([admins], NOW + 6 * HOUR)).toBeUndefined()
  })

  it('is the one from a source where one is asked for, though another outlasts it', () => {
    const admins = grant({ id: 'admins', source: 'admins', expiresAt: new Date(NOW + 5 * HOUR) })
    const owner = grant({ id: 'owner' })
    expect(liveGrant([owner, admins], NOW, 'admins')?.id).toBe('admins')
    expect(liveGrant([owner], NOW, 'admins')).toBeUndefined()
    expect(liveGrant([owner, grant({ id: 'ended', source: 'admins', revokedAt: new Date(NOW) })], NOW, 'admins')).toBeUndefined()
  })
})

describe('grantGiver', () => {
  it('says who gave it from the workspace’s side, or who approved it and for whom', () => {
    expect(grantGiver(grant({}))).toBe('Given by Ada Okafor')
    expect(grantGiver(grant({ source: 'admins', grantedBy: { id: 'grace@example.com', name: 'Grace' }, requestedBy: 'linus@example.com' }))).toBe('Approved by Grace, asked for by linus@example.com')
    // A super admin's own request approves itself.
    expect(grantGiver(grant({ source: 'admins', grantedBy: { id: 'grace@example.com', name: 'Grace' }, requestedBy: 'grace@example.com' }))).toBe('Approved by Grace')
  })
})

describe('workspaceFigures', () => {
  const diagnostics: AdminWorkspaceDiagnostics = {
    storageVersion: 3, instanceStartedAt: new Date(NOW), sessions: { build: 5, use: 0 }, activeAgentChatIds: [4], pendingAgentCalls: 0, pendingActions: 2, chats: 12,
    hooks: { total: 1, enabled: 1 }, observers: 2, storageBytes: 12_440_000,
    present: [{ key: 'a', user: ADA, role: 'build' }, { key: 'b', user: ADA, role: 'build' }, { key: 'c', user: { type: 'user', id: 'bao@example.com', name: 'Bao' }, role: 'use' }],
  }

  it('counts each person present once, however many windows they have it open in', () => {
    expect(workspaceFigures(diagnostics, undefined)).toContainEqual({ value: '2', label: 'people here now' })
  })

  it('words each figure by its count, and leaves the gadgets out until the description is read', () => {
    expect(workspaceFigures(diagnostics, undefined)).toEqual([
      { value: '12', label: 'chats' },
      { value: '2', label: 'people here now' },
      { value: '1', label: 'agent turn running or paused' },
      { value: '0', label: 'calls waiting for an agent' },
      { value: '2', label: 'actions waiting' },
      { value: '12.4 MB', label: 'stored' },
    ])
    const workpieces = [
      { id: 1, urlId: 'u1', type: 'gadget' as const, title: 'Roadmap' },
      { id: 2, type: 'worktree' as const, title: 'repo', chatId: 4, pinBase: 'a', headCommit: 'b', baseCommit: 'c' },
    ]
    expect(workspaceFigures(diagnostics, { workpieces })).toContainEqual({ value: '1', label: 'gadget' })
  })
})

const chat = (fields: Partial<AiChatMetadata>): AiChatMetadata => ({ id: 1, title: 'Chat', started: new Date(NOW), lastActive: new Date(NOW), mode: 'review', ...fields })

describe('chatMarks', () => {
  it('marks an agent at work, a decision awaited and a last turn that failed, and nothing of a chat at rest', () => {
    expect(chatMarks(chat({}))).toEqual([])
    expect(chatMarks(chat({ activeAgent: { type: 'agent', id: 'model', name: 'Model' } }))).toEqual(['working'])
    expect(chatMarks(chat({ awaitingDecision: true, lastTurnFailed: true }))).toEqual(['waiting', 'failed'])
  })
})

describe('accessName', () => {
  it('says what a collaborator may do', () => {
    expect(accessName({ role: 'build' })).toBe('Can edit')
    expect(accessName({ role: 'use', gadgetIds: [3] })).toBe('Can use 1 gadget')
    expect(accessName({ role: 'use', gadgetIds: [3, 4], viewOnly: [4] })).toBe('Can use 2 gadgets')
  })
})

const connection = (fields: Partial<AdminGatekeeperInfo>): AdminGatekeeperInfo => ({
  id: 7, vendorId: 'google', creationSpec: { type: 'gatekeeper', vendorId: 'google', typeUrlPattern: 'https://drive.google.com/*' }, bindings: [], hooks: [], ...fields,
})

describe('a connection', () => {
  it('is named by its service as the deployment names it, or by the service’s id where it does not', () => {
    expect(vendorName(VENDORS, 'google')).toBe('Google')
    expect(vendorName(VENDORS, 'linear')).toBe('linear')
    expect(vendorName(undefined, 'google')).toBe('google')
  })

  it('is listed by its resource, with its service, who added it and what is bound to it', () => {
    const sheet = connection({ resourceTitle: 'Q3 numbers', createdBy: ADA, bindings: [{ gadgetId: 1, name: 'SHEET' }] })
    expect(connectionTitle(sheet, VENDORS)).toBe('Q3 numbers')
    expect(connectionFacts(sheet, VENDORS)).toEqual(['Google', 'Added by Ada Okafor', '1 gadget binding', '0 automations'])
  })

  it('is listed by what it is where it has no resource', () => {
    const model = connection({ vendorId: undefined, creationSpec: { type: 'aiModel', modelId: 'm', provider: 'anthropic', modelName: 'claude-sonnet' }, createdBy: ADA })
    expect(connectionTitle(model, VENDORS)).toBe('claude-sonnet')
    expect(connectionFacts(model, VENDORS)).toEqual(['Model', 'Added by Ada Okafor', '0 gadget bindings', '0 automations'])
    expect(connectionTitle(connection({ vendorId: undefined, creationSpec: { type: 'admin' } }), VENDORS)).toBe('Admin connection')
  })

  it('says its service once, and that nobody added one every workspace is given', () => {
    const ambient = connection({ vendorId: 'context', creationSpec: { type: 'ambient', vendorId: 'context', accountId: 1 } })
    expect(connectionTitle(ambient, VENDORS)).toBe('Context Library')
    expect(connectionFacts(ambient, VENDORS)).toEqual(['Given to every workspace', '0 gadget bindings', '0 automations'])
  })
})

const entry = (fields: Partial<ActionLogEntry>) => ({
  id: 9, from: 'agent', resourceTitle: 'Q3 numbers', createdAt: new Date(NOW), state: 'pending', type: 'action', description: { title: 'Add a row', description: '' }, ...fields,
}) as ActionLogEntry

describe('activityFacts', () => {
  it('says what it reached, its kind and where it came from, by the chat’s title where the chats are read', () => {
    expect(activityFacts(entry({ chatId: 4 }), 'Add a row', 'Budget review')).toEqual(['Q3 numbers', 'Action', 'From an agent in “Budget review”'])
    expect(activityFacts(entry({ chatId: 4 }), 'Add a row', undefined)).toEqual(['Q3 numbers', 'Action', 'From an agent in chat 4'])
  })

  it('does not say the resource twice where the title names it, and names no chat for what came from outside one', () => {
    expect(activityFacts(entry({ from: 'hook', type: 'bindHook' }), 'Q3 numbers', undefined)).toEqual(['Automation set up', 'From an automation'])
    expect(activityFacts(entry({ from: 'gadget', type: 'observation' }), 'Read Q3 numbers', undefined)).toEqual(['Observation', 'From a gadget’s code'])
  })
})

describe('viewFailureOf', () => {
  it('says inspection is off, and where it is turned on, for a deployment that allows none', () => {
    expect(viewFailureOf(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.accessOff))).toEqual({
      message: 'Inspection is turned off on this deployment. It is turned on under Admin access.',
      refused: true,
      needsGrant: false,
      levelOff: true,
    })
  })

  it('says a view that ran out is opened again', () => {
    expect(viewFailureOf(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.viewExpired))).toEqual({ message: 'This view has run out. Open it again to go on.', refused: true, needsGrant: false, levelOff: false })
  })

  it('gives any other refusal in the deployment’s words, and tells it from a failure that is not one', () => {
    expect(viewFailureOf(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.userNotFound))).toEqual({ message: 'User not found.', refused: true, needsGrant: false, levelOff: false })
    expect(viewFailureOf(new Error('The connection was lost.'))).toEqual({ message: 'The connection was lost.', refused: false, needsGrant: false, levelOff: false })
    expect(viewFailureOf('gone')).toEqual({ message: 'gone', refused: false, needsGrant: false, levelOff: false })
  })

  it('says a read refused for want of a grant is one, which opening the view again does not get past', () => {
    expect(viewFailureOf(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.grantRequired))).toMatchObject({ refused: true, needsGrant: true })
  })

  it('says a read refused because the deployment does not let admins look that far is one, which the settings should be read again for', () => {
    expect(viewFailureOf(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.contentOff))).toMatchObject({ refused: true, levelOff: true, needsGrant: false })
    expect(viewFailureOf(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.accessOff))).toMatchObject({ refused: true, levelOff: true })
  })
})
