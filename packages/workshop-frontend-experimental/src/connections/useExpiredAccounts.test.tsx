// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectFlowStart } from '@gadgets/workshop-shared/api'
import type { ConnectedAccount } from './connectionList'
import type { AccountsSnapshot } from './useConnections'
import { runExpiredReconnect, useExpiredAccounts } from './useExpiredAccounts'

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
    expect(latest.liveExpired).toBeUndefined()

    // 2. Repeated update while already expired: still no live notice.
    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', true),
      ],
    })
    expect(latest.liveExpired).toBeUndefined()

    // 3. Healthy -> expired transition in the same generation: badge + live notice.
    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', false),
      ],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([1, 2])
    expect(latest.liveExpired?.id).toBe(2)

    // 4. Dismissal hides the live notice while keeping the expired indicator.
    await act(async () => {
      latest.dismissLiveExpired(2)
    })
    expect(latest.liveExpired).toBeUndefined()
    expect(latest.expired.map((a) => a.id)).toEqual([1, 2])

    // 5. Recovery clears expired status; subsequent expiry triggers a fresh live notice.
    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', true),
      ],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([1])
    expect(latest.reconnected?.id).toBe(2)
    await act(async () => {
      latest.dismissReconnected()
    })
    expect(latest.reconnected).toBeUndefined()
    await renderSnapshot({
      generation: 1,
      accounts: [
        makeAccount(1, 'slack', 'Slack', false),
        makeAccount(2, 'google', 'Google', false),
      ],
    })
    expect(latest.liveExpired?.id).toBe(2)

    // 6. Disconnection (account removed) clears both expired list and live notice (without showing reconnected).
    await renderSnapshot({
      generation: 1,
      accounts: [makeAccount(1, 'slack', 'Slack', false)],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([1])
    expect(latest.liveExpired).toBeUndefined()
    expect(latest.reconnected).toBeUndefined()

    // 7. API replacement (generation 2) with empty initial snapshot clears stale expired state.
    await renderSnapshot({
      generation: 2,
      accounts: [],
    })
    expect(latest.expired).toEqual([])
    expect(latest.liveExpired).toBeUndefined()

    // 8. API replacement (generation 3) with already-expired account stays quiet (no live notice).
    await renderSnapshot({
      generation: 3,
      accounts: [makeAccount(3, 'notion', 'Notion', false)],
    })
    expect(latest.expired.map((a) => a.id)).toEqual([3])
    expect(latest.liveExpired).toBeUndefined()
  })
})

describe('runExpiredReconnect', () => {
  const flow: ConnectFlowStart = { url: 'https://workshop.example/reconnect/2', nonce: 'a'.repeat(64) }

  it('surfaces popup-blocker throws after reconnectAccount succeeds and allows retry', async () => {
    const reconnectAccount = vi.fn<(id: number) => Promise<ConnectFlowStart>>(async () => flow)
    const openWindow = vi.fn<(start: ConnectFlowStart) => void>()
    const onSuccess = vi.fn<(id: number) => void>()
    const onError = vi.fn<(id: number, message: string) => void>()

    // 1. RPC succeeds, but openConnectWindow() throws synchronously (e.g. popup blocked).
    openWindow.mockImplementationOnce(() => {
      throw new Error('Popup blocked by browser')
    })
    await runExpiredReconnect({ id: 2, name: 'Google', reconnectAccount, openWindow, onSuccess, onError })
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledExactlyOnceWith(2, 'Couldn’t reconnect Google: Popup blocked by browser')

    // 2. Retry succeeds -> onSuccess dismisses the notice.
    await runExpiredReconnect({ id: 2, name: 'Google', reconnectAccount, openWindow, onSuccess, onError })
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith(2)
  })

  it('surfaces reconnectAccount RPC failures without dismissing', async () => {
    const reconnectAccount = vi.fn<(id: number) => Promise<ConnectFlowStart>>(async () => {
      throw new Error('Network unavailable')
    })
    const openWindow = vi.fn<(start: ConnectFlowStart) => void>()
    const onSuccess = vi.fn<(id: number) => void>()
    const onError = vi.fn<(id: number, message: string) => void>()

    await runExpiredReconnect({ id: 5, name: 'Slack', reconnectAccount, openWindow, onSuccess, onError })
    expect(openWindow).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledExactlyOnceWith(5, 'Couldn’t reconnect Slack: Network unavailable')
  })
})
