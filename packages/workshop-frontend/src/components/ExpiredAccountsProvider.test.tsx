// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type {
  AuthenticatedApi,
  ConnectedAccountsFilter,
  ConnectedAccountsSubscriber,
  ConnectFlowStart,
} from '@gadgets/workshop-shared/api'

interface AddedToast {
  id: string
  title?: string
  description?: string
  variant?: string
  actions?: Array<{ children: string; onClick?: () => void }>
  onClose?: () => void
}

const mocks = vi.hoisted(() => {
  let seq = 0
  return {
    added: [] as AddedToast[],
    closed: [] as string[],
    openConnectWindow: vi.fn<() => Promise<'connected' | 'cancelled'>>(),
    addToast: vi.fn<(toast: Omit<AddedToast, 'id'>) => string>((toast) => {
      const id = `toast-${++seq}`
      mocks.added.push({ ...toast, id })
      return id
    }),
    closeToast: vi.fn<(id: string) => void>((id) => {
      mocks.closed.push(id)
    }),
    reset() {
      seq = 0
      this.added = []
      this.closed = []
      this.openConnectWindow.mockReset()
      this.addToast.mockClear()
      this.closeToast.mockClear()
    },
  }
})

vi.mock('@cloudflare/kumo', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useKumoToastManager: () => ({
    add: mocks.addToast,
    close: mocks.closeToast,
  }),
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={to} {...props}>{children}</a>
  ),
}))

vi.mock('../connectHandoff', () => ({
  openConnectWindow: (...args: unknown[]) => mocks.openConnectWindow(...(args as [])),
}))

import { ExpiredAccountsProvider, ExpiredGatekeepersButton } from './ExpiredAccountsProvider'
import { AuthPopupCancelledError } from '../features/native-app/authPopup'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  host = undefined
  root = undefined
  mocks.reset()
})

describe('ExpiredAccountsProvider & ExpiredGatekeepersButton', () => {
  it('stays quiet on initial load, toasts on live expiry with Reconnect, and shows the top-bar button only when expired accounts exist', async () => {
    let liveSubscriber!: ConnectedAccountsSubscriber
    let capturedFilter: ConnectedAccountsFilter | undefined
    const reconnectAccount = vi.fn<(id: number) => Promise<ConnectFlowStart>>(async (id) => ({
      url: `https://workshop.example/reconnect/${id}`,
      nonce: 'a'.repeat(64),
    }))
    mocks.openConnectWindow.mockResolvedValue('connected')

    const api = {
      subscribeConnectedAccounts: (
        subscriber: ConnectedAccountsSubscriber,
        filter?: ConnectedAccountsFilter,
      ) => {
        liveSubscriber = subscriber
        capturedFilter = filter
        subscriber.add(
          1,
          { displayName: 'old@work.com', avatar: { url: '' } },
          { displayName: 'Slack', url: 'https://slack.com' },
          [],
          false,
          'slack',
        )
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
      reconnectAccount,
    } as unknown as RpcStub<AuthenticatedApi>

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await act(async () => {
      root!.render(
        <ExpiredAccountsProvider authenticatedApi={api}>
          <ExpiredGatekeepersButton />
        </ExpiredAccountsProvider>,
      )
    })

    expect(capturedFilter).toEqual({ expiredOnly: true })
    // Already expired on page load -> no toast, but top-bar button IS visible.
    expect(mocks.added).toHaveLength(0)
    expect(host.querySelector('a[href="/gatekeepers"]')?.getAttribute('aria-label'))
      .toBe('Gatekeepers (1 connection needs reconnection)')

    // Repeated add for already-expired account -> still no toast.
    await act(async () => {
      liveSubscriber.add(
        1,
        { displayName: 'old@work.com', avatar: { url: '' } },
        { displayName: 'Slack', url: 'https://slack.com' },
        [],
        false,
        'slack',
      )
    })
    expect(mocks.added).toHaveLength(0)

    // Newly expired account after ready() -> toast with Reconnect action.
    await act(async () => {
      liveSubscriber.add(
        2,
        { displayName: 'alice@work.com', avatar: { url: '' } },
        { displayName: 'Google', url: 'https://google.com' },
        [],
        false,
        'google',
      )
    })
    expect(mocks.added).toHaveLength(1)
    expect(mocks.added[0]).toMatchObject({
      title: 'Google disconnected',
      description: 'alice@work.com needs reconnection.',
      variant: 'warning',
    })
    expect(host.querySelector('a[href="/gatekeepers"]')?.getAttribute('aria-label'))
      .toBe('Gatekeepers (2 connections need reconnection)')

    // Clicking Reconnect runs reconnectAccount + openConnectWindow and closes the toast.
    const reconnectAction = mocks.added[0]!.actions?.find((a) => a.children === 'Reconnect')
    expect(reconnectAction).toBeDefined()
    await act(async () => {
      reconnectAction!.onClick?.()
    })
    expect(reconnectAccount).toHaveBeenCalledExactlyOnceWith(2)
    expect(mocks.openConnectWindow).toHaveBeenCalledTimes(1)
    expect(mocks.closed).toContain(mocks.added[0]!.id)

    // Removing all expired accounts hides the top-bar button completely.
    await act(async () => {
      liveSubscriber.remove(1)
      liveSubscriber.remove(2)
    })
    expect(host.querySelector('a[href="/gatekeepers"]')).toBeNull()

    // Re-expiring after recovery shows a fresh toast and auto-closes on remove().
    await act(async () => {
      liveSubscriber.add(
        2,
        { displayName: 'alice@work.com', avatar: { url: '' } },
        { displayName: 'Google', url: 'https://google.com' },
        [],
        false,
        'google',
      )
    })
    expect(mocks.added).toHaveLength(2)
    const secondToastId = mocks.added[1]!.id
    await act(async () => {
      liveSubscriber.remove(2)
    })
    expect(mocks.closed).toContain(secondToastId)
  })

  it('clears stale expired indicator when replaced with an API whose initial snapshot is empty', async () => {
    const makeApi = (expiredIds: number[]) =>
      ({
        subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
          for (const id of expiredIds) {
            subscriber.add(
              id,
              { displayName: 'old@work.com', avatar: { url: '' } },
              { displayName: 'Slack', url: 'https://slack.com' },
              [],
              false,
              'slack',
            )
          }
          subscriber.ready()
          return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
        },
        reconnectAccount: vi.fn<(id: number) => Promise<ConnectFlowStart>>(),
      }) as unknown as RpcStub<AuthenticatedApi>

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await act(async () => {
      root!.render(
        <ExpiredAccountsProvider authenticatedApi={makeApi([1])}>
          <ExpiredGatekeepersButton />
        </ExpiredAccountsProvider>,
      )
    })
    expect(host.querySelector('a[href="/gatekeepers"]')).not.toBeNull()

    // Replacement API has 0 expired accounts and only emits ready().
    await act(async () => {
      root!.render(
        <ExpiredAccountsProvider authenticatedApi={makeApi([])}>
          <ExpiredGatekeepersButton />
        </ExpiredAccountsProvider>,
      )
    })
    expect(host.querySelector('a[href="/gatekeepers"]')).toBeNull()
    expect(mocks.added).toHaveLength(0)
  })

  it('surfaces reconnect errors while keeping the retry action, and ignores native popup cancellation', async () => {
    let liveSubscriber!: ConnectedAccountsSubscriber
    const reconnectAccount = vi.fn<(id: number) => Promise<ConnectFlowStart>>(async (id) => ({
      url: `https://workshop.example/reconnect/${id}`,
      nonce: 'b'.repeat(64),
    }))
    const api = {
      subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
        liveSubscriber = subscriber
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
      reconnectAccount,
    } as unknown as RpcStub<AuthenticatedApi>

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await act(async () => {
      root!.render(
        <ExpiredAccountsProvider authenticatedApi={api}>
          <ExpiredGatekeepersButton />
        </ExpiredAccountsProvider>,
      )
    })

    await act(async () => {
      liveSubscriber.add(
        7,
        { displayName: 'bob@work.com', avatar: { url: '' } },
        { displayName: 'Google', url: 'https://google.com' },
        [],
        false,
        'google',
      )
    })
    const warningToast = mocks.added[0]!
    const reconnectAction = warningToast.actions!.find((a) => a.children === 'Reconnect')!

    // 1. Intentional native cancellation -> no error toast, warning toast stays open for retry.
    mocks.openConnectWindow.mockRejectedValueOnce(new AuthPopupCancelledError())
    await act(async () => {
      reconnectAction.onClick?.()
    })
    expect(mocks.added).toHaveLength(1)
    expect(mocks.closed).not.toContain(warningToast.id)

    // 2. Real failure -> error toast shown, warning toast stays open so user can retry.
    mocks.openConnectWindow.mockRejectedValueOnce(new Error('Popup blocked'))
    await act(async () => {
      reconnectAction.onClick?.()
    })
    expect(mocks.added).toHaveLength(2)
    expect(mocks.added[1]).toMatchObject({
      title: 'Failed to reconnect',
      description: 'Popup blocked',
      variant: 'error',
    })
    expect(mocks.closed).not.toContain(warningToast.id)

    // 3. Retry succeeds -> warning toast closes.
    mocks.openConnectWindow.mockResolvedValueOnce('connected')
    await act(async () => {
      reconnectAction.onClick?.()
    })
    expect(mocks.closed).toContain(warningToast.id)
  })
})
