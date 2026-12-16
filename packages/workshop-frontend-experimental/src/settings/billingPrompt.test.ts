import { describe, expect, it, vi } from 'vitest'
import type { CloudflareUsageInfo } from '@gadgets/workshop-shared/api'
import { accountsToChoose, billingPromptHeld, holdBillingPrompt, subscribeBillingPromptHolds } from './billingPrompt'
import type { UsageState } from './useUsage'

const usage = (patch: Partial<CloudflareUsageInfo> = {}): CloudflareUsageInfo => ({
  cloudflareLimitsEnabled: true,
  unlimited: false,
  dailyUsed: 3,
  dailyLimit: 20,
  remaining: 17,
  connected: false,
  balance: null,
  ...patch,
})

const ACCOUNTS = [{ accountId: 'a1', accountName: 'Ada’s account' }, { accountId: 'b2', accountName: 'Analytical Engines Ltd' }]

describe('accountsToChoose', () => {
  it('is the connection’s accounts while one has still to be chosen', () => {
    const state: UsageState = { status: 'ready', usage: usage({ connected: true, needsAccountSelection: true }), accounts: ACCOUNTS }
    expect(accountsToChoose(state)).toBe(ACCOUNTS)
  })

  it('asks nothing before the usage is read, or where it could not be', () => {
    expect(accountsToChoose({ status: 'loading' })).toBeUndefined()
    expect(accountsToChoose({ status: 'failed', message: 'The server did not answer.', retry: () => {} })).toBeUndefined()
  })

  it('asks nothing of someone who has not connected Cloudflare, or whose account is chosen', () => {
    expect(accountsToChoose({ status: 'ready', usage: usage() })).toBeUndefined()
    expect(accountsToChoose({ status: 'ready', usage: usage({ connected: true, accountId: 'a1', accountName: 'Ada’s account', balance: 4 }) })).toBeUndefined()
    expect(accountsToChoose({ status: 'ready', usage: usage({ connected: true, needsAccountSelection: false }), accounts: ACCOUNTS })).toBeUndefined()
    // Not connected, whatever else is said.
    expect(accountsToChoose({ status: 'ready', usage: usage({ needsAccountSelection: true }), accounts: ACCOUNTS })).toBeUndefined()
  })

  it('still asks where the connection lists no account, with the same empty list each time', () => {
    const none: UsageState = { status: 'ready', usage: usage({ connected: true, needsAccountSelection: true }), accounts: [] }
    const unlisted: UsageState = { status: 'ready', usage: usage({ connected: true, needsAccountSelection: true }) }
    expect(accountsToChoose(none)).toEqual([])
    expect(accountsToChoose(unlisted)).toEqual([])
    expect(accountsToChoose(unlisted)).toBe(accountsToChoose(unlisted))
  })
})

describe('holdBillingPrompt', () => {
  it('holds the prompt back until every hold is let go, telling whoever listens each time', () => {
    const heard = vi.fn<() => void>()
    const stop = subscribeBillingPromptHolds(heard)
    expect(billingPromptHeld()).toBe(false)

    const first = holdBillingPrompt()
    const second = holdBillingPrompt()
    expect(billingPromptHeld()).toBe(true)
    expect(heard).toHaveBeenCalledTimes(2)

    first()
    expect(billingPromptHeld()).toBe(true)
    second()
    expect(billingPromptHeld()).toBe(false)
    expect(heard).toHaveBeenCalledTimes(4)

    // Let go twice, it is let go once.
    second()
    expect(heard).toHaveBeenCalledTimes(4)

    stop()
    holdBillingPrompt()()
    expect(heard).toHaveBeenCalledTimes(4)
  })
})
