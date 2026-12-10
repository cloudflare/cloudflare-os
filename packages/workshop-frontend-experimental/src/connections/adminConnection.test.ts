import { describe, expect, it } from 'vitest'
import { mayOfferAdminConnection } from './adminConnection'
import { ADMIN_CHOICE, ADMIN_KEY, AGENT_KEY, MODEL_KEY, addableServices } from './connectionChoices'

const WORKSPACES = [
  { id: 'mine' },
  { id: 'shared', owner: { type: 'user' as const, id: 'grace@example.com', name: 'Grace Hopper' } },
]

describe('mayOfferAdminConnection', () => {
  it('offers it to a deployment admin in a workspace of their own', () => {
    expect(mayOfferAdminConnection({ admin: true, workspaces: WORKSPACES, workspaceId: 'mine' })).toBe(true)
  })

  it('offers it to nobody else, nor until the server has said they are one', () => {
    expect(mayOfferAdminConnection({ admin: false, workspaces: WORKSPACES, workspaceId: 'mine' })).toBe(false)
    expect(mayOfferAdminConnection({ admin: undefined, workspaces: WORKSPACES, workspaceId: 'mine' })).toBe(false)
  })

  it('does not offer it in a workspace shared with them, whose reads would be made as its owner', () => {
    expect(mayOfferAdminConnection({ admin: true, workspaces: WORKSPACES, workspaceId: 'shared' })).toBe(false)
  })

  it('does not offer it in a workspace that is not listed, or while none are read', () => {
    expect(mayOfferAdminConnection({ admin: true, workspaces: WORKSPACES, workspaceId: 'other' })).toBe(false)
    expect(mayOfferAdminConnection({ admin: true, workspaces: undefined, workspaceId: 'mine' })).toBe(false)
  })

  it('offers it where a workspace is about to be made for them, which is then their own', () => {
    expect(mayOfferAdminConnection({ admin: true, workspaces: WORKSPACES, orNew: true })).toBe(true)
    expect(mayOfferAdminConnection({ admin: true, workspaces: WORKSPACES })).toBe(false)
    expect(mayOfferAdminConnection({ admin: false, workspaces: WORKSPACES, orNew: true })).toBe(false)
  })

  it('offers it in the workspace the page made for the chat, which is not listed until it has one', () => {
    // Made for the first connection or the commands, a new chat's workspace has an id before it is listed.
    expect(mayOfferAdminConnection({ admin: true, workspaces: WORKSPACES, workspaceId: 'made-here', orNew: true })).toBe(false)
    expect(mayOfferAdminConnection({ admin: true, workspaces: WORKSPACES, workspaceId: 'made-here', ownWorkspaceId: 'made-here', orNew: true })).toBe(true)
    expect(mayOfferAdminConnection({ admin: false, workspaces: WORKSPACES, workspaceId: 'made-here', ownWorkspaceId: 'made-here' })).toBe(false)
    // One the user chose in its place is judged by the list, as before.
    expect(mayOfferAdminConnection({ admin: true, workspaces: [], workspaceId: 'chosen', ownWorkspaceId: 'made-here' })).toBe(false)
  })
})

describe('addableServices', () => {
  it('lists the admin connection after a model and an agent, only where it is offered', () => {
    expect(addableServices([]).map(({ key }) => key)).toEqual([MODEL_KEY, AGENT_KEY])
    const offered = addableServices([], { admin: true })
    expect(offered.map(({ key }) => key)).toEqual([MODEL_KEY, AGENT_KEY, ADMIN_KEY])
    // The one kind it has, so that choosing it opens at its own page.
    expect(offered[2].kinds).toEqual([ADMIN_CHOICE])
  })
})
