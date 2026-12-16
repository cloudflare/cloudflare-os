import { describe, expect, it } from 'vitest'
import { reportWorkspaceAccess } from './reportWorkspaceAccess'

const OLGA = { type: 'user', id: 'olga', name: 'Olga Owner' } as const

describe('reportWorkspaceAccess', () => {
  it('is the owner’s for a workspace that names no other owner, whatever else it says', () => {
    expect(reportWorkspaceAccess({})).toBe('owner')
    expect(reportWorkspaceAccess({ role: 'build', ownerInvitesOnly: true })).toBe('owner')
  })

  it('lets a collaborator who can edit the workspace give admins access to it', () => {
    expect(reportWorkspaceAccess({ owner: OLGA, role: 'build' })).toBe('edit')
    // A role that was never recorded is "build".
    expect(reportWorkspaceAccess({ owner: OLGA })).toBe('edit')
  })

  it('does not where only the owner adds people to the workspace', () => {
    expect(reportWorkspaceAccess({ owner: OLGA, role: 'build', ownerInvitesOnly: true })).toBe('view')
  })

  it('does not for a collaborator who can only use it', () => {
    expect(reportWorkspaceAccess({ owner: OLGA, role: 'use' })).toBe('view')
  })

  it('counts a workspace that is not read yet as no access to give', () => {
    expect(reportWorkspaceAccess(null)).toBe('view')
    expect(reportWorkspaceAccess(undefined)).toBe('view')
  })
})
