import { describe, expect, it } from 'vitest'
import type { AdminGatekeeperInfo, AdminObserver, AdminObserverRefusalCause, WorkpieceSummary } from '@gadgets/workshop-shared/api'
import { sharingStanding } from './sharingStanding'

const profile = (id: string) => ({ type: 'user', id, name: id }) as const
const wiki = { id: 7, resourceTitle: 'Runbooks', vendorId: 'wiki' } as AdminGatekeeperInfo
const vendorName = (vendorId: string) => (vendorId === 'wiki' ? 'Wiki' : vendorId)
const at = new Date('2026-12-17T15:20:00Z')
const gadgets = [{ id: 2, type: 'gadget', title: 'Budget' }, { id: 3, type: 'gadget', title: '' }] as WorkpieceSummary[]

describe('sharingStanding', () => {
  it('knows nothing of someone the workspace keeps no record of, or has verified nothing for', () => {
    expect(sharingStanding('tomas', [], gadgets, [wiki], vendorName)).toEqual({ kind: 'unknown' })
    expect(sharingStanding('tomas', [{ profile: profile('tomas'), accountChoices: [] }], gadgets, [wiki], vendorName)).toEqual({ kind: 'unknown' })
  })

  it('says how many connections an admitted open verified', () => {
    const observers: AdminObserver[] = [{ profile: profile('priya'), accountChoices: [{ gatekeeperId: 7, accountId: 3, vendorId: 'wiki' }] }]
    expect(sharingStanding('priya', observers, gadgets, [wiki], vendorName)).toEqual({ kind: 'verified', connections: 1 })
  })

  it('names each connection that refused the latest open, and why, over what was verified before', () => {
    const observers: AdminObserver[] = [{
      profile: profile('tomas'),
      accountChoices: [{ gatekeeperId: 7, accountId: 3, vendorId: 'wiki' }],
      lastRefusal: { at, connections: [{ gatekeeperId: 7, vendorId: 'wiki', cause: 'requirements_denied' }, { gatekeeperId: 9, cause: 'account_gone' }] },
    }]
    expect(sharingStanding('tomas', observers, gadgets, [wiki], vendorName)).toEqual({
      kind: 'refused',
      at,
      opened: 'it',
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
    const standing = sharingStanding('tomas', observers, gadgets, undefined, vendorName)
    expect(standing.kind === 'refused' && standing.connections.map(({ name }) => name)).toEqual(['Wiki (connection 7)', 'Connection 9'])
  })

  it('names the gadget a refused open was of, by its id where it has no title or is no longer listed', () => {
    const refusedOf = (gadgetId: number): AdminObserver[] => [{
      profile: profile('priya'), accountChoices: [],
      lastRefusal: { at, gadgetId, connections: [{ gatekeeperId: 7, vendorId: 'wiki', cause: 'account_gone' }] },
    }]
    const opened = (gadgetId: number) => {
      const standing = sharingStanding('priya', refusedOf(gadgetId), gadgets, [wiki], vendorName)
      return standing.kind === 'refused' && standing.opened
    }
    expect(opened(2)).toBe('the gadget “Budget”')
    expect(opened(3)).toBe('an untitled gadget (gadget 3)')
    expect(opened(9)).toBe('gadget 9, which it no longer lists')
  })

  it('does not guess at a step it does not know', () => {
    const observers: AdminObserver[] = [{
      profile: profile('tomas'), accountChoices: [],
      lastRefusal: { at, connections: [{ gatekeeperId: 7, vendorId: 'wiki', cause: 'something_new' as AdminObserverRefusalCause }] },
    }]
    const standing = sharingStanding('tomas', observers, gadgets, [wiki], vendorName)
    expect(standing.kind === 'refused' && standing.connections[0]!.why).toBe('for a reason this page does not know')
  })
})
