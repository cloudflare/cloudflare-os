import { describe, expect, it } from 'vitest'
import type {
  AdminAccessRecord,
  AdminAuditRecord,
  AdminSettingRecord,
  AdminUserAccessRecord,
} from '@gadgets/workshop-shared/api'
import {
  AUDIT_METHOD_GROUPS, auditFilterOf, filesRequest, filterKey, isFiltered, targetUserOf, withContentReads,
  withoutUnmatchedPending,
  withPendingRequests,
} from './auditFilter'

const AT = new Date('2026-10-21T09:15:00Z')

const workspaceRecord = (patch: Partial<AdminAccessRecord> = {}): AdminAccessRecord => ({
  kind: 'workspace',
  at: AT,
  admin: 'admin',
  sessionId: 'session-1',
  via: 'cli',
  workspaceId: 'ws-1',
  workspaceOwner: 'grace',
  workspaceTitle: 'Quarterly report',
  method: 'describe',
  args: {},
  reason: 'Agent stuck',
  requested: 'metadata',
  access: 'metadata',
  exposed: 'metadata',
  ...patch,
})

const userRecord = (patch: Partial<AdminUserAccessRecord> = {}): AdminUserAccessRecord => ({
  kind: 'user',
  at: AT,
  admin: 'admin',
  sessionId: 'session-1',
  via: 'cli',
  userId: 'linus',
  method: 'describe',
  args: {},
  reason: 'Cannot sign in',
  access: 'metadata',
  ...patch,
})

const settingRecord: AdminSettingRecord = {
  kind: 'setting',
  at: AT,
  admin: 'admin',
  sessionId: 'session-1',
  via: 'api',
  method: 'setSiteName',
  changes: [{ setting: 'siteName', before: 'Old name', after: 'New name' }],
}

describe('AUDIT_METHOD_GROUPS', () => {
  // Both views have a describe(), and the Action filter lists a method once.
  it('names each method once, the ones a workspace’s view and a user account’s share included', () => {
    const methods = AUDIT_METHOD_GROUPS.flatMap((group) => group.methods)

    expect(methods).toContain('inspectUser')
    expect(methods.filter((method) => method === 'describe')).toEqual(['describe'])
    expect(new Set(methods).size).toBe(methods.length)
  })
})

describe('targetUserOf', () => {
  it('is a workspace’s owner, or the user whose account was inspected', () => {
    expect(targetUserOf(workspaceRecord())).toBe('grace')
    expect(targetUserOf(userRecord())).toBe('linus')
  })

  it('is no one for a workspace whose owner is unknown, and for a setting change', () => {
    expect(targetUserOf(workspaceRecord({ workspaceOwner: '' }))).toBeUndefined()
    expect(targetUserOf(settingRecord)).toBeUndefined()
  })
})

describe('auditFilterOf', () => {
  it('reads each filter an address names', () => {
    expect(auditFilterOf({
      section: 'admin-audit', admin: 'ada', method: 'describe', kind: 'workspace', workspace: 'ws-1', owner: 'grace', exposed: 'content', pending: true,
    })).toEqual({ admin: 'ada', method: 'describe', kind: 'workspace', workspace: 'ws-1', owner: 'grace', exposed: 'content', pending: true })
  })

  it('is no filter for an address that names none', () => {
    expect(auditFilterOf({})).toEqual({})
    expect(auditFilterOf({ section: 'admin-audit' })).toEqual({})
  })

  it('leaves out what is malformed, and keeps the rest', () => {
    expect(auditFilterOf({ admin: '', method: 'toString', kind: 'everything', workspace: ['ws-1'], exposed: 'nothing', pending: 'true', owner: 'grace' }))
      .toEqual({ owner: 'grace' })
    expect(auditFilterOf({ pending: false })).toEqual({})
  })

  // The router reads `?admin=42` as a number, and writes a string that looks like one unquoted.
  it('takes a name the address reads as a number or a boolean as the name it was written as', () => {
    expect(auditFilterOf({ admin: 42, owner: true, workspace: 7 })).toEqual({ admin: '42', owner: 'true', workspace: '7' })
  })
})

describe('isFiltered and filterKey', () => {
  it('counts only filters that are set', () => {
    expect(isFiltered({})).toBe(false)
    expect(isFiltered({ admin: undefined })).toBe(false)
    expect(isFiltered({ kind: 'user' })).toBe(true)
  })

  it('tells filters apart, but not a filter left unset from one never set', () => {
    expect(filterKey({ admin: 'ada' })).not.toBe(filterKey({ owner: 'ada' }))
    expect(filterKey({ admin: undefined })).toBe(filterKey({}))
  })

  it('tells apart what calls exposed and Pending requests only', () => {
    expect(filterKey({ exposed: 'content' })).not.toBe(filterKey({}))
    expect(filterKey({ pending: true })).not.toBe(filterKey({}))
  })
})

describe('withPendingRequests', () => {
  it('drops what no request’s record has, and keeps the rest', () => {
    expect(withPendingRequests({ admin: 'ada', kind: 'write', method: 'stopAgent', exposed: 'content' }))
      .toEqual({ admin: 'ada', pending: true })
  })

  it('keeps the kind and the action of a request’s record', () => {
    expect(withPendingRequests({ kind: 'grant', method: 'requestContentAccess' }))
      .toEqual({ kind: 'grant', method: 'requestContentAccess', pending: true })
  })
})

describe('withoutUnmatchedPending', () => {
  it('drops Pending requests only once another choice rules out every request', () => {
    expect(withoutUnmatchedPending({ pending: true, exposed: 'metadata' })).toEqual({ exposed: 'metadata', pending: undefined })
    expect(withoutUnmatchedPending({ pending: true, kind: 'workspace' })).toEqual({ kind: 'workspace', pending: undefined })
    expect(withoutUnmatchedPending({ pending: true, method: 'describe' })).toEqual({ method: 'describe', pending: undefined })
  })

  it('keeps it beside what a request’s record has', () => {
    const filter = { pending: true, kind: 'grant', method: 'requestContentAccess', admin: 'ada' } as const
    expect(withoutUnmatchedPending(filter)).toBe(filter)
  })
})

describe('withContentReads', () => {
  it('drops a kind no content read has, the action and Pending requests only', () => {
    expect(withContentReads({ owner: 'grace', kind: 'grant', method: 'requestContentAccess', pending: true }))
      .toEqual({ owner: 'grace', exposed: 'content' })
  })

  // listFiles is a workspace's own method, and never returns content.
  it('keeps a workspace call’s kind, but not a workspace method', () => {
    expect(withContentReads({ kind: 'workspace', method: 'listFiles' })).toEqual({ kind: 'workspace', exposed: 'content' })
  })
})

describe('a request to transfer a workspace', () => {
  const grant = { kind: 'grant', requestId: 'request-1' } as const

  it('files a request, as one to read content does, and no other step does', () => {
    const record = (method: string) => ({ ...grant, method }) as unknown as AdminAuditRecord
    expect(filesRequest(record('requestOwnershipTransfer'))).toBe(true)
    expect(filesRequest(record('requestContentAccess'))).toBe(true)
    expect(filesRequest(record('approveOwnershipTransfer'))).toBe(false)
    expect(filesRequest(record('denyOwnershipTransfer'))).toBe(false)
  })

  it('stays the Action filter when Pending requests only is set, and keeps it set', () => {
    expect(withPendingRequests({ kind: 'grant', method: 'requestOwnershipTransfer' }))
      .toEqual({ kind: 'grant', method: 'requestOwnershipTransfer', pending: true })
    const pending = { method: 'requestOwnershipTransfer', pending: true } as const
    expect(withoutUnmatchedPending(pending)).toBe(pending)
    expect(withoutUnmatchedPending({ method: 'approveOwnershipTransfer', pending: true }))
      .toEqual({ method: 'approveOwnershipTransfer', pending: undefined })
  })
})
