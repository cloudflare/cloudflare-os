import { describe, expect, it, vi } from 'vitest'
import type { AiChatAuthorInfo, CollaboratorInfo, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { connectNotice, preflightConnect } from '@gadgets/workshop-shared/connect-preflight'

const person = (id: string, name: string, access: CollaboratorInfo['access']): CollaboratorInfo => ({
  profile: { type: 'user', id, name },
  access,
  addedBy: [],
})

const profile = (id: string, name: string): AiChatAuthorInfo => ({ type: 'user', id, name })

const fakeOverseer = (collaborators: CollaboratorInfo[]) => () => ({
  listCollaborators: async () => collaborators,
}) as unknown as ReturnType<Parameters<typeof preflightConnect>[0]>

const mailCandidate = { vendorId: 'google', resourceTypeId: 'gmail' }

describe('connectAccessWarning', () => {
  it('returns undefined for non-ownerOnly resources with no blocked collaborators, and warns for solo ownerOnly', () => {
    expect(connectNotice({ ownerOnly: false, blocked: [], unknown: [] }, 'ada')).toBeUndefined()
    expect(connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, 'ada')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account, so others won’t be able to open this workspace.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, 'ada', true)).toEqual({
      title: 'This locks down live use of this gadget',
      description: 'This resource is private to one account. Others can still view a snapshot of this gadget.',
    })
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

  it('picks build collaborators for workspaces and live use collaborators for gadgets', async () => {
    const collaborators: CollaboratorInfo[] = [
      person('bob', 'Bob', { role: 'build' }),
      person('ryan', 'Ryan', { role: 'use', gadgetIds: [7] }),
      person('carol', 'Carol', { role: 'use', gadgetIds: [7], viewOnly: [7] }),
      person('dana', 'Dana', { role: 'use', gadgetIds: [9] }),
    ]

    const ws = await preflightConnect(fakeOverseer(collaborators), mailCandidate, undefined, { ownerOnly: true })
    expect(ws.blocked.map((p) => p.name)).toEqual(['Bob'])

    // Gadget 7: build collaborators + live gadget 7 users (not view-only, not gadget 9).
    const gadget = await preflightConnect(fakeOverseer(collaborators), mailCandidate, { gadgetId: 7 }, { ownerOnly: true })
    expect(gadget.blocked.map((p) => p.name)).toEqual(['Bob', 'Ryan'])
  })

  it('does not warn on a private workspace that only has a shared gadget', async () => {
    const gadgetOnly: CollaboratorInfo[] = [
      person('ryan', 'Ryan', { role: 'use', gadgetIds: [7] }),
      person('carol', 'Carol', { role: 'use', gadgetIds: [7], viewOnly: [7] }),
    ]
    const open = fakeOverseer(gadgetOnly)
    expect((await preflightConnect(open, mailCandidate, undefined, { ownerOnly: true })).blocked).toEqual([])
    expect((await preflightConnect(open, mailCandidate, { gadgetId: 7 }, { ownerOnly: true })).blocked.map((p) => p.name)).toEqual(['Ryan'])
    expect((await preflightConnect(open, mailCandidate, { gadgetId: 9 }, { ownerOnly: true })).blocked).toEqual([])
  })

  it('resolves ownerOnly via listVendors when not pre-supplied, skipping listCollaborators for shareable resources', async () => {
    const vendors: GatekeeperVendorInfo[] = [{
      id: 'google',
      description: { displayName: 'Google', url: 'https://google.com' },
      supportedResources: [
        { id: 'gmail', urlPattern: 'https://mail.google.com/*', title: 'Gmail', description: '', ownerOnly: true },
        { id: 'docs', urlPattern: 'https://docs.google.com/document/d/*', title: 'Google Docs', description: '' },
      ],
    }]
    const listVendors = vi.fn<() => Promise<GatekeeperVendorInfo[]>>(async () => vendors)
    const listCollaborators = vi.fn<() => Promise<CollaboratorInfo[]>>(async () => [person('bob', 'Bob', { role: 'build' })])
    const open = () => ({ listCollaborators }) as unknown as ReturnType<Parameters<typeof preflightConnect>[0]>

    const gmail = await preflightConnect(
      open,
      { vendorId: 'google', urlPattern: 'https://mail.google.com/*' },
      undefined,
      { listVendors },
    )
    expect(gmail.ownerOnly).toBe(true)
    expect(gmail.blocked.map((p) => p.name)).toEqual(['Bob'])
    expect(listCollaborators).toHaveBeenCalledTimes(1)

    listCollaborators.mockClear()
    const docs = await preflightConnect(
      open,
      { vendorId: 'google', urlPattern: 'https://docs.google.com/document/d/*' },
      undefined,
      { listVendors },
    )
    expect(docs).toEqual({ ownerOnly: false, blocked: [], unknown: [] })
    expect(listCollaborators).not.toHaveBeenCalled()
  })
})
