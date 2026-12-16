import { describe, expect, it } from 'vitest'
import { RpcStub, RpcTarget } from 'capnweb'
import type { AuthenticatedApi, ObserverBindingNeed, ObserverConfigCallback } from '@gadgets/workshop-shared/api'
import { withObserverAccess } from './ObserverAccessProvider'

type Given = RpcStub<ObserverConfigCallback> | undefined
const NEEDS: ObserverBindingNeed[] = [{ gatekeeperId: 4, vendorId: 'google', resourceTitle: 'Plan' }]
const URL_ID = '0123456789abcdef0123456789abcdef'

class FakeGadget extends RpcTarget {
  title() {
    return 'Plan'
  }
}

class FakeOverseer extends RpcTarget {
  constructor(private readonly given: Given[]) {
    super()
  }

  getGadget(_id: number, configure?: Given) {
    this.given.push(configure?.dup())
    return new FakeGadget()
  }

  title() {
    return 'Notes'
  }
}

class FakeApi extends RpcTarget {
  given: Given[] = []

  openWorkspace(_id: string, _key?: string, configure?: Given) {
    this.given.push(configure?.dup())
    return new FakeOverseer(this.given)
  }

  opened: string[] = []

  openGadget(urlId: string, key?: string) {
    this.opened.push(`${urlId} ${key ?? ''}`)
    return new FakeOverseer(this.given)
  }
}

// Each question asked, by what its open named the workspace by.
const asked: string[] = []
const configure = (what: string, workspaceId: string) => {
  const target = new (class extends RpcTarget {
    configure(needs: ObserverBindingNeed[]) {
      asked.push(`${what} of ${workspaceId}: ${needs.length}`)
      return [{ gatekeeperId: 4, accountId: 9 }]
    }
  })()
  return new RpcStub(target) as unknown as RpcStub<ObserverConfigCallback>
}

describe('an API that asks the user to confirm their access', () => {
  it('gives every open, and every gadget got from one, the way to ask, still pipelined', async () => {
    const fake = new FakeApi()
    const api = withObserverAccess(new RpcStub(fake) as unknown as RpcStub<AuthenticatedApi>, configure) as unknown as RpcStub<FakeApi>
    const overseer = api.openWorkspace('notes')
    expect(await overseer.getGadget(3).title()).toBe('Plan')
    expect(await overseer.title()).toBe('Notes')
    expect(fake.given).toHaveLength(2)
    for (const given of fake.given) expect(await given!.configure(NEEDS)).toEqual([{ gatekeeperId: 4, accountId: 9 }])
    expect(asked).toEqual(['this workspace of notes: 1', 'this gadget of notes: 1'])
    overseer[Symbol.dispose]()
  })

  it('opens a gadget’s link as it is, and gives the gadget got from it the way to ask, known by the link, which says nothing of its workspace', async () => {
    asked.length = 0
    const fake = new FakeApi()
    const api = withObserverAccess(new RpcStub(fake) as unknown as RpcStub<AuthenticatedApi>, configure) as unknown as RpcStub<FakeApi>
    const overseer = api.openGadget(URL_ID, 'k3y')
    expect(await overseer.getGadget(3).title()).toBe('Plan')
    expect(fake.opened).toEqual([`${URL_ID} k3y`])
    expect(fake.given).toHaveLength(1)
    expect(await fake.given[0]!.configure(NEEDS)).toEqual([{ gatekeeperId: 4, accountId: 9 }])
    expect(asked).toEqual([`this gadget of ${URL_ID}: 1`])
    overseer[Symbol.dispose]()
  })
})
