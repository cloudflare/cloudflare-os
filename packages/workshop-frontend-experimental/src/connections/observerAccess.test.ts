import { describe, expect, it } from 'vitest'
import type { GatekeeperVendorInfo, ObserverBindingNeed } from '@gadgets/workshop-shared/api'
import type { SupportedResource } from '@gadgets/workshop-shared/gatekeeper'
import { protectedResources } from '@/workspaces/sharingRules'
import type { ConnectedAccount } from './connectionList'
import { accessNames, accountChoices, accountWillDo, chooseForService, defaultChoices, missingAccess, requiredAccess, requiredAccessFor, sharingAccount } from './observerAccess'

const DOCS: SupportedResource = { id: 'docs', urlPattern: 'https://docs.google.com/*', grantable: true } as SupportedResource
const SHEETS: SupportedResource = { id: 'sheets', urlPattern: 'https://sheets.google.com/*', grantable: true } as SupportedResource
const google = { id: 'google', description: { displayName: 'Google' }, supportedResources: [DOCS] } as unknown as GatekeeperVendorInfo
const slack = { id: 'slack', description: { displayName: 'Slack' }, supportedResources: [] } as unknown as GatekeeperVendorInfo
const need = (gatekeeperId: number, more: Partial<ObserverBindingNeed> = {}): ObserverBindingNeed =>
  ({ gatekeeperId, vendorId: 'google', resourceTitle: 'Plan', resourceUrl: 'https://docs.google.com/d/1', ...more })
const account = (id: number, more: Partial<ConnectedAccount> = {}): ConnectedAccount => ({
  id,
  vendorId: 'google',
  vendor: google.description,
  description: { displayName: `Account ${id}`, grantedResourceTypeIds: ['docs'] },
  supportedResources: [DOCS],
  credentialsValid: true,
  ...more,
} as ConnectedAccount)

describe('confirming access to protected resources', () => {
  it('answers every connection that reads a resource with the one account chosen for it', () => {
    const resources = protectedResources([need(1), need(2), need(3, { resourceUrl: undefined, resourceTitle: 'Notes' })], [google])!
    expect(resources.map(({ needs }) => needs.length)).toEqual([2, 1])
    const chosen = defaultChoices(resources, [account(7), account(8)], new Map())
    expect(accountChoices(resources, chosen)).toEqual([
      { gatekeeperId: 1, accountId: 7 },
      { gatekeeperId: 2, accountId: 7 },
      { gatekeeperId: 3, accountId: 7 },
    ])
    expect(accountChoices(resources, new Map([[resources[0]!.key, 8]]))).toBeUndefined()
  })

  it('keeps what was chosen while it is there, and prefers the account just refused', () => {
    const [resource] = protectedResources([need(1, { failure: { accountId: 8, reason: 'No access' } })], [google])!
    expect(defaultChoices([resource!], [account(7), account(8)], new Map()).get(resource!.key)).toBe(8)
    expect(defaultChoices([resource!], [account(7), account(8)], new Map([[resource!.key, 7]])).get(resource!.key)).toBe(7)
    expect(defaultChoices([resource!], [account(7)], new Map([[resource!.key, 9]])).get(resource!.key)).toBe(7)
  })

  it('will do with an account that is signed in and given the kind of access the resource is', () => {
    const [resource] = protectedResources([need(1)], [google])!
    expect(requiredAccess(resource!, google)).toEqual(['docs'])
    expect(accountWillDo(resource!, google, account(7))).toBe(true)
    expect(accountWillDo(resource!, google, account(7, { credentialsValid: false }))).toBe(false)
    const ungranted = account(7, { description: { displayName: 'Ada', grantedResourceTypeIds: [] } as unknown as ConnectedAccount['description'] })
    expect(missingAccess(ungranted, ['docs'])).toEqual(['docs'])
    expect(accountWillDo(resource!, google, ungranted)).toBe(false)
  })

  it('names the kinds of access an account was not given as its service does, the account’s own list first', () => {
    const titled = { ...DOCS, title: 'Google Doc' } as SupportedResource
    const vendor = { ...google, supportedResources: [titled] } as GatekeeperVendorInfo
    expect(accessNames(['docs', 'sheets'], vendor)).toEqual(['Google Doc'])
    expect(accessNames(['docs'], vendor, account(7, { supportedResources: [{ ...titled, title: 'Doc' } as SupportedResource] }))).toEqual(['Doc'])
    expect(accessNames(['docs'], undefined)).toEqual([])
  })
})

describe('choosing an account once for a service', () => {
  const doc = (gatekeeperId: number, title: string, more: Partial<ObserverBindingNeed> = {}) =>
    need(gatekeeperId, { resourceTitle: title, resourceUrl: `https://docs.google.com/d/${gatekeeperId}`, ...more })
  const channel = need(9, { vendorId: 'Slack', resourceTitle: '#planning', resourceUrl: undefined })
  const resources = protectedResources([doc(1, 'Plan'), doc(2, 'Budget'), doc(3, 'Notes'), channel], [google, slack])!
  const [plan, budget, notes, planning] = resources
  const accounts = [account(7), account(8), account(20, { vendorId: 'slack', vendor: slack.description })]

  it('shows everything read there with the account, what was shown with another included, and nothing read elsewhere', () => {
    const exception = new Map(defaultChoices(resources, accounts, new Map())).set(budget!.key, 8)
    const chosen = chooseForService(resources, exception, { vendorId: 'GOOGLE' }, 8)
    expect(resources.map(({ key }) => chosen.get(key))).toEqual([8, 8, 8, 20])
    expect(accountChoices(resources, chosen)).toEqual([
      { gatekeeperId: 1, accountId: 8 },
      { gatekeeperId: 2, accountId: 8 },
      { gatekeeperId: 3, accountId: 8 },
      { gatekeeperId: 9, accountId: 20 },
    ])
  })

  it('leaves one resource shown with another account until the service is chosen for again', () => {
    const chosen = defaultChoices(resources, accounts, new Map([[budget!.key, 8]]))
    expect(resources.map(({ key }) => chosen.get(key))).toEqual([7, 8, 7, 20])
    expect(sharingAccount(resources, chosen, plan!).map(({ title }) => title)).toEqual(['Plan', 'Notes'])
    expect(sharingAccount(resources, chosen, budget!).map(({ title }) => title)).toEqual(['Budget'])
    expect(sharingAccount(resources, chosen, planning!).map(({ title }) => title)).toEqual(['#planning'])
  })

  it('starts a service on the account just refused for one of its resources, so that it starts on one', () => {
    const again = protectedResources([doc(1, 'Plan'), doc(2, 'Budget', { failure: { accountId: 8, reason: 'No access' } }), channel], [google, slack])!
    const chosen = defaultChoices(again, accounts, new Map())
    expect(again.map(({ key }) => chosen.get(key))).toEqual([8, 8, 20])
  })

  it('asks once for every kind of access the resources an account is chosen for need', () => {
    const vendor = { ...google, supportedResources: [DOCS, SHEETS] } as GatekeeperVendorInfo
    const sheet = protectedResources([need(4, { resourceTitle: 'Forecast', resourceUrl: 'https://sheets.google.com/d/4' })], [vendor])![0]!
    expect(requiredAccessFor([plan!, notes!, sheet], vendor)).toEqual(['docs', 'sheets'])
    expect(missingAccess(account(7), requiredAccessFor([plan!, sheet], vendor))).toEqual(['sheets'])
  })
})

