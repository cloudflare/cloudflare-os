import { describe, expect, it } from 'vitest'
import type { CollaboratorInfo } from '@gadgets/workshop-shared/api'
import { affectedCollaborators, ownerOnlyConnectNotice } from './connectAccessWarning'

const person = (id: string, name: string, access: CollaboratorInfo['access']): CollaboratorInfo => ({
  profile: { type: 'user', id, name },
  addedBy: [],
  access,
})

describe('affectedCollaborators', () => {
  it('includes build collaborators, excludes viewer and owner, and only includes live gadget users when adding to a gadget', () => {
    const collaborators: CollaboratorInfo[] = [
      person('ada', 'Ada', { role: 'build' }),
      person('bob', 'Bob', { role: 'build' }),
      person('ryan', 'Ryan', { role: 'use', gadgetIds: [7] }),
      person('carol', 'Carol', { role: 'use', gadgetIds: [7], viewOnly: [7] }),
      person('dana', 'Dana', { role: 'use', gadgetIds: [9] }),
    ]

    // Owner adding to workspace: only non-owner build collaborators.
    expect(affectedCollaborators(collaborators, 'ada', 'ada')).toEqual(['Bob'])
    // Non-owner build collaborator adding to workspace: owner is excluded, viewer is warned about self-lockout.
    expect(affectedCollaborators(collaborators, 'bob', 'ada')).toEqual(['You'])
    // Owner adding to gadget 7: build collaborators + live gadget 7 users (not view-only, not gadget 9).
    expect(affectedCollaborators(collaborators, 'ada', 'ada', 7)).toEqual(['Bob', 'Ryan'])
  })

  it('does not warn on a private workspace that only has a shared gadget', () => {
    const gadgetOnly: CollaboratorInfo[] = [
      person('ryan', 'Ryan', { role: 'use', gadgetIds: [7] }),
      person('carol', 'Carol', { role: 'use', gadgetIds: [7], viewOnly: [7] }),
    ]
    expect(affectedCollaborators(gadgetOnly, 'ada', 'ada')).toEqual([])
    expect(affectedCollaborators(gadgetOnly, 'ada', 'ada', 7)).toEqual(['Ryan'])
    expect(affectedCollaborators(gadgetOnly, 'ada', 'ada', 9)).toEqual([])
  })
})

describe('ownerOnlyConnectNotice', () => {
  it('returns undefined when no collaborators are affected', () => {
    expect(ownerOnlyConnectNotice([])).toBeUndefined()
  })

  it('formats 1, 2, and 3+ affected collaborators for workspace and gadget targets', () => {
    expect(ownerOnlyConnectNotice(['Bob'])).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Bob won’t be able to open this workspace.',
    })
    expect(ownerOnlyConnectNotice(['Bob', 'Ryan'], true)).toEqual({
      title: 'This locks down live use of this gadget',
      description: 'This resource is private to one account. Bob and Ryan won’t be able to use this gadget live.',
    })
    expect(ownerOnlyConnectNotice(['Bob', 'Ryan', 'Carol'])).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Bob, Ryan and 1 other won’t be able to open this workspace.',
    })
    expect(ownerOnlyConnectNotice(['Bob', 'Ryan', 'Carol', 'Dana'])).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Bob, Ryan and 2 others won’t be able to open this workspace.',
    })
  })
})
