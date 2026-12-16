import { describe, expect, it } from 'vitest'
import type { AiChatAuthorInfo, CollaboratorInfo } from '@gadgets/workshop-shared/api'
import { connectNotice, preflightConnect } from '@gadgets/workshop-shared/connect-preflight'

const person = (id: string, name: string, access: CollaboratorInfo['access']): CollaboratorInfo => ({
  profile: { id, name },
  access,
})

const profile = (id: string, name: string): AiChatAuthorInfo => ({ id, name })

const fakeOverseer = (collaborators: CollaboratorInfo[], owner?: AiChatAuthorInfo) => () => ({
  getMetadata: async () => ({ owner }),
  listCollaborators: async () => collaborators,
}) as unknown as ReturnType<Parameters<typeof preflightConnect>[0]>

const mailCandidate = { vendorId: 'google', resourceTypeId: 'gmail' }

describe('connectAccessWarning', () => {
  it('returns undefined when no collaborators are blocked', () => {
    expect(connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, 'ada')).toBeUndefined()
  })

  it('formats 1, 2, 3+ blocked collaborators and labels an affected viewer as You', () => {
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob')], unknown: [] }, 'ada')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Bob won’t be able to open this workspace.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob')], unknown: [] }, 'bob')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. You won’t be able to open this workspace.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob'), profile('ryan', 'Ryan')], unknown: [] }, 'ada', true)).toEqual({
      title: 'This locks down live use of this gadget',
      description: 'This resource is private to one account. Bob and Ryan won’t be able to use this gadget live.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob'), profile('ryan', 'Ryan'), profile('carol', 'Carol')], unknown: [] }, 'ada')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Bob, Ryan and 1 other won’t be able to open this workspace.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob'), profile('ryan', 'Ryan'), profile('carol', 'Carol'), profile('dana', 'Dana')], unknown: [] }, 'ada')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Bob, Ryan and 2 others won’t be able to open this workspace.',
    })
  })

  it('picks non-owner build collaborators for workspaces and live use collaborators for gadgets', async () => {
    const collaborators: CollaboratorInfo[] = [
      person('ada', 'Ada', { role: 'build' }),
      person('bob', 'Bob', { role: 'build' }),
      person('ryan', 'Ryan', { role: 'use', gadgetIds: [7] }),
      person('carol', 'Carol', { role: 'use', gadgetIds: [7], viewOnly: [7] }),
      person('dana', 'Dana', { role: 'use', gadgetIds: [9] }),
    ]

    // Owner viewing: metadata.owner is undefined, so viewer ('ada') is the owner.
    const ws = await preflightConnect(fakeOverseer(collaborators), mailCandidate, undefined, { viewerId: 'ada', ownerOnly: true })
    expect(ws.blocked.map((p) => p.name)).toEqual(['Bob'])

    // Non-owner builder viewing: metadata.owner is Ada, so Bob is warned about self-lockout.
    const self = await preflightConnect(fakeOverseer(collaborators, profile('ada', 'Ada')), mailCandidate, undefined, { viewerId: 'bob', ownerOnly: true })
    expect(self.blocked.map((p) => p.name)).toEqual(['Bob'])

    // Gadget 7: non-owner build collaborators + live gadget 7 users (not view-only, not gadget 9).
    const gadget = await preflightConnect(fakeOverseer(collaborators), mailCandidate, { gadgetId: 7 }, { viewerId: 'ada', ownerOnly: true })
    expect(gadget.blocked.map((p) => p.name)).toEqual(['Bob', 'Ryan'])
  })

  it('does not warn on a private workspace that only has a shared gadget', async () => {
    const gadgetOnly: CollaboratorInfo[] = [
      person('ryan', 'Ryan', { role: 'use', gadgetIds: [7] }),
      person('carol', 'Carol', { role: 'use', gadgetIds: [7], viewOnly: [7] }),
    ]
    const open = fakeOverseer(gadgetOnly)
    expect((await preflightConnect(open, mailCandidate, undefined, { viewerId: 'ada', ownerOnly: true })).blocked).toEqual([])
    expect((await preflightConnect(open, mailCandidate, { gadgetId: 7 }, { viewerId: 'ada', ownerOnly: true })).blocked.map((p) => p.name)).toEqual(['Ryan'])
    expect((await preflightConnect(open, mailCandidate, { gadgetId: 9 }, { viewerId: 'ada', ownerOnly: true })).blocked).toEqual([])
  })
})
