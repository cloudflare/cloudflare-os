import { describe, expect, it } from 'vitest'
import type { AdminGatekeeperInfo, AdminObserver, AdminObserverRefusalCause } from '@gadgets/workshop-shared/api'
import { sharingStanding } from './sharingStanding'

const profile = (id: string) => ({ type: 'user', id, name: id }) as const
const wiki = { id: 7, resourceTitle: 'Runbooks', vendorId: 'wiki' } as AdminGatekeeperInfo
const vendorName = (vendorId: string) => (vendorId === 'wiki' ? 'Wiki' : vendorId)
const at = new Date('2026-12-17T15:20:00Z')

describe('sharingStanding', () => {
  it('knows nothing of someone the workspace keeps no record of, or has verified nothing for', () => {
    expect(sharingStanding('tomas', [], [wiki], vendorName)).toEqual({ kind: 'unknown' })
    expect(sharingStanding('tomas', [{ profile: profile('tomas'), accountChoices: [] }], [wiki], vendorName)).toEqual({ kind: 'unknown' })
  })

  it('says how many connections an admitted open verified', () => {
    const observers: AdminObserver[] = [{ profile: profile('priya'), accountChoices: [{ gatekeeperId: 7, accountId: 3, vendorId: 'wiki' }] }]
    expect(sharingStanding('priya', observers, [wiki], vendorName)).toEqual({ kind: 'verified', connections: 1 })
  })

  it('names each connection that refused the latest open, and why, over what was verified before', () => {
    const observers: AdminObserver[] = [{
      profile: profile('tomas'),
      accountChoices: [{ gatekeeperId: 7, accountId: 3, vendorId: 'wiki' }],
      lastRefusal: { at, connections: [{ gatekeeperId: 7, vendorId: 'wiki', cause: 'requirements_denied' }, { gatekeeperId: 9, cause: 'account_gone' }] },
    }]
    expect(sharingStanding('tomas', observers, [wiki], vendorName)).toEqual({
      kind: 'refused',
      at,
      gadget: false,
      connections: [
        { name: 'Wiki (Runbooks)', why: 'their account can’t reach something this workspace read through it' },
        { name: 'A connection since removed', why: 'their account for it is no longer connected' },
      ],
    })
  })

  it('does not call a connection removed before the connections are read, naming it by its service and id', () => {
    const observers: AdminObserver[] = [{
      profile: profile('tomas'), accountChoices: [],
      lastRefusal: { at, connections: [{ gatekeeperId: 7, vendorId: 'wiki', cause: 'requirements_denied' }, { gatekeeperId: 9, cause: 'account_gone' }] },
    }]
    const standing = sharingStanding('tomas', observers, undefined, vendorName)
    expect(standing.kind === 'refused' && standing.connections.map(({ name }) => name)).toEqual(['Wiki (connection 7)', 'Connection 9'])
  })

  it('says a refusal was of a gadget they were given, where it was', () => {
    const observers: AdminObserver[] = [{
      profile: profile('priya'), accountChoices: [],
      lastRefusal: { at, gadgetId: 2, connections: [{ gatekeeperId: 7, vendorId: 'wiki', cause: 'account_gone' }] },
    }]
    expect(sharingStanding('priya', observers, [wiki], vendorName)).toMatchObject({ kind: 'refused', gadget: true })
  })

  it('does not guess at a step it does not know', () => {
    const observers: AdminObserver[] = [{
      profile: profile('tomas'), accountChoices: [],
      lastRefusal: { at, connections: [{ gatekeeperId: 7, vendorId: 'wiki', cause: 'something_new' as AdminObserverRefusalCause }] },
    }]
    const standing = sharingStanding('tomas', observers, [wiki], vendorName)
    expect(standing.kind === 'refused' && standing.connections[0]!.why).toBe('for a reason this page does not know')
  })
})
