import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatGatekeeperInfo, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { chatGatekeepersOf, isUnauthorized, servicesOf, undescribed, withDeadline } from './chatGatekeepers'

const spec = (vendorId: string) => ({ type: 'gatekeeper', vendorId, typeUrlPattern: '' }) as const
const DOCS = { id: 'google-docs', description: { displayName: 'Google Docs', logo: { url: 'https://example.com/docs.svg' }, color: '#4285f4' }, supportedResources: [] } as unknown as GatekeeperVendorInfo
const LISTED: ChatGatekeeperInfo[] = [
  { id: 61, resourceTitle: 'Decisions', resourceUrl: 'https://docs.example.com/d', creationSpec: spec('google-docs'), hasGadgetUi: true },
  { id: 62, creationSpec: { type: 'ambient', vendorId: 'context', accountId: 1 }, hasGadgetUi: false, items: [{ anchor: 'doc-1', label: 'Q3 plan' }] },
  { id: 63, resourceTitle: 'Old doc', creationSpec: spec('google-docs') },
]

afterEach(() => {
  vi.useRealTimers()
})

describe('chatGatekeepersOf', () => {
  it('lists the chat’s connections at once, whether an old one draws not known until it says, with services once those are read', () => {
    const bare = chatGatekeepersOf(LISTED, new Map(), () => undefined)
    expect(bare.map(({ id, hasGadgetUi, service }) => [id, hasGadgetUi, service])).toEqual([[61, true, undefined], [62, false, undefined], [63, undefined, undefined]])
    expect(bare[1]).toEqual({ id: 62, title: '', hasGadgetUi: false, items: [{ anchor: 'doc-1', label: 'Q3 plan' }] })
    expect(undescribed(LISTED)).toEqual([63])
    const known = chatGatekeepersOf(LISTED, servicesOf([DOCS]), (id) => (id === 63 ? true : undefined))
    expect(known[2]).toMatchObject({ id: 63, title: 'Old doc', hasGadgetUi: true, service: { name: 'Google Docs', logoUrl: 'https://example.com/docs.svg', color: '#4285f4' } })
    expect(known[0]).toMatchObject({ url: 'https://docs.example.com/d' })
  })
})

describe('withDeadline', () => {
  it('gives up on a reply that never comes, letting go of what waits on it', async () => {
    vi.useFakeTimers()
    const release = vi.fn<() => void>()
    const never = withDeadline(new Promise<never>(() => {}), 1000, release)
    const caught = never.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(1000)
    expect(release).toHaveBeenCalledOnce()
    expect(await caught).toBeInstanceOf(Error)
    const soon = vi.fn<() => void>()
    await expect(withDeadline(Promise.resolve(3), 1000, soon)).resolves.toBe(3)
    await vi.advanceTimersByTimeAsync(1000)
    expect(soon).not.toHaveBeenCalled()
  })
})

describe('isUnauthorized', () => {
  it('tells the refusal of a session that may only use a workspace’s gadgets', () => {
    expect(isUnauthorized(new Error('Unauthorized: this collaborator only has permission to use the gadget’s UI.'))).toBe(true)
    expect(isUnauthorized(new Error('Timed out'))).toBe(false)
  })
})
