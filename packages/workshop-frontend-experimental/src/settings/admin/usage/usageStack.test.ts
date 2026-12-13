import { describe, expect, it } from 'vitest'
import { shownAfter, usageItemKey } from './usageStack'
import type { UsageItem } from './usageShow'

const maya: UsageItem = { kind: 'person', person: { id: 'maya', name: 'Maya Patel' } }
const scanner: UsageItem = { kind: 'gadget', ref: 7, title: 'Receipt Scanner' }
const google: UsageItem = { kind: 'gatekeeper', vendorId: 'google' }
const desk: UsageItem = { kind: 'blueprint', ref: 7, title: 'Sales Deal Desk' }
const finance: UsageItem = { kind: 'workspace', ref: 7, title: 'Finance' }

describe('usageItemKey', () => {
  it('tells kinds apart that share an id', () => {
    expect(new Set([scanner, desk, finance].map(usageItemKey)).size).toBe(3)
  })

  it('is the same however much was known of an item', () => {
    expect(usageItemKey({ ...scanner, workspaceTitle: 'Finance', owner: { id: 'maya', name: 'Maya' } })).toBe(usageItemKey(scanner))
  })
})

describe('shownAfter', () => {
  it('opens the first item on its own', () => {
    expect(shownAfter([], maya)).toEqual([maya])
  })

  it('puts a new item on top, so Back returns to the one before', () => {
    expect(shownAfter([maya, scanner], google)).toEqual([maya, scanner, google])
  })

  it('goes back to an item already on the way back instead of showing it twice', () => {
    expect(shownAfter([maya, scanner, google], { kind: 'person', person: { id: 'maya', name: 'Maya Patel' } })).toEqual([maya])
  })

  it('leaves the items alone when the one on top is shown again', () => {
    expect(shownAfter([maya, scanner], scanner)).toEqual([maya, scanner])
  })
})
