// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectedAccount } from './connectionList'
import type { AccountsSnapshot } from './useConnections'
import { useExpiredAccounts } from './useExpiredAccounts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const makeAccount = (id: number, vendorId: string, vendorName: string, credentialsValid: boolean): ConnectedAccount => ({
  id,
  vendorId,
  credentialsValid,
  description: { displayName: `user-${id}@work.com`, avatar: { url: '' } },
  vendor: { displayName: vendorName, url: `https://${vendorId}.example` },
  supportedResources: [],
})

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  host = undefined
  root = undefined
})

describe('useExpiredAccounts', () => {
  it('handles quiet baseline, live expiry, dedup, recovery, re-expiry, dismissal, and API replacement', async () => {
    let latest!: ReturnType<typeof useExpiredAccounts>
    function Harness({ snapshot }: { snapshot: AccountsSnapshot | undefined }) {
      latest = useExpiredAccounts(snapshot)
      return null
    }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const renderSnapshot = async (snapshot: AccountsSnapshot | undefined) => {
      await act(async () => {
        root!.render(<Harness snapshot={snapshot} />)
      })
    }

    // 1. Initially expired account: listed in expired, no live notice.
    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', true),
      ],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([1])
    expect(latest.notice).toBeUndefined()

    // 2. Repeated update while already expired: still no live notice.
    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', true),
      ],
    })
    expect(latest.notice).toBeUndefined()

    // 3. Healthy -> expired transition in the same generation: badge + expired notice.
    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', false),
      ],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([1, 2])
    expect(latest.notice).toMatchObject({ kind: 'expired', account: { id: 2 } })

    // 4. Dismissal hides the notice while keeping the expired indicator.
    await act(async () => {
      latest.dismissNotice()
    })
    expect(latest.notice).toBeUndefined()
    expect(latest.expired.map((a) => a.id)).toEqual([1, 2])

    // 5. Recovery clears expired status and shows reconnected confirmation; subsequent expiry fires a fresh notice.
    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', true),
      ],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([1])
    expect(latest.notice).toMatchObject({ kind: 'reconnected', account: { id: 2 } })
    await act(async () => {
      latest.dismissNotice()
    })
    expect(latest.notice).toBeUndefined()

    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', false),
      ],
    })
    expect(latest.notice).toMatchObject({ kind: 'expired', account: { id: 2 } })

    // 6. Disconnection (account removed) clears both expired list and notice (without showing reconnected).
    await renderSnapshot({
      generation: 1,
      accounts: [makeAccount(1, 'slack', 'Slack', false)],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([1])
    expect(latest.notice).toBeUndefined()

    // 7. API replacement (generation 2) with empty initial snapshot clears stale expired state.
    await renderSnapshot({
      generation: 2,
      accounts: [],
    })
    expect(latest.expired).toEqual([])
    expect(latest.notice).toBeUndefined()

    // 8. API replacement (generation 3) with already-expired account stays quiet (no live notice).
    await renderSnapshot({
      generation: 3,
      accounts: [makeAccount(3, 'notion', 'Notion', false)],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([3])
    expect(latest.notice).toBeUndefined()

    // 9. Notice details follow the current account, including across replacement snapshots.
    const account = makeAccount(4, 'slack', 'Slack', true)
    await renderSnapshot({ generation: 3, accounts: [account] })
    await renderSnapshot({ generation: 3, accounts: [{ ...account, credentialsValid: false }] })
    for (const generation of [3, 4]) {
      const updated = {
        ...account, credentialsValid: false,
        description: { ...account.description, displayName: `replacement-${generation}@work.com` },
      }
      await renderSnapshot({ generation, accounts: [updated] })
      expect(latest.notice).toEqual({ kind: 'expired', account: updated })
    }
    await renderSnapshot({ generation: 4, accounts: [account] })
    const renamed = { ...account, description: { ...account.description, displayName: 'renamed@work.com' } }
    await renderSnapshot({ generation: 4, accounts: [renamed] })
    expect(latest.notice).toEqual({ kind: 'reconnected', account: renamed })
    await renderSnapshot({ generation: 4, accounts: [] })
    expect(latest.notice).toBeUndefined()
  })
})
