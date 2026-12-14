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
    navigate: vi.fn<(opts: { to: string }) => Promise<void>>(async () => {}),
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
      this.navigate.mockClear()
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
  useNavigate: () => mocks.navigate,
}))

import { ExpiredAccountsProvider, ExpiredGatekeepersButton } from './ExpiredAccountsProvider'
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

    // Clicking Reconnect navigates to /gatekeepers and closes the toast.
    const reconnectAction = mocks.added[0]!.actions?.find((a) => a.children === 'Reconnect')
    expect(reconnectAction).toBeDefined()
    await act(async () => {
      reconnectAction!.onClick?.()
    })
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: '/gatekeepers' })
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

  it.each([{ expiredIds: [] }, { expiredIds: [2] }])('hides the previous API snapshot while waiting for replacement accounts $expiredIds', async ({ expiredIds }) => {
    let currentSubscriber!: ConnectedAccountsSubscriber
    const makeApi = (expiredIds: number[], deferReady = false) =>
      ({
        subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
          currentSubscriber = subscriber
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
          if (!deferReady) subscriber.ready()
          return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
        },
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

    const previousSubscriber = currentSubscriber
    // The new API may belong to a different user; don't wait for ready() to hide old accounts.
    await act(async () => {
      root!.render(
        <ExpiredAccountsProvider authenticatedApi={makeApi(expiredIds, true)}>
          <ExpiredGatekeepersButton />
        </ExpiredAccountsProvider>,
      )
    })
    expect(host.querySelector('a[href="/gatekeepers"]')).toBeNull()
    await act(async () => previousSubscriber.ready())
    expect(host.querySelector('a[href="/gatekeepers"]')).toBeNull()
    await act(async () => currentSubscriber.ready())
    expect(Boolean(host.querySelector('a[href="/gatekeepers"]'))).toBe(expiredIds.length > 0)
    expect(mocks.added).toHaveLength(0)
  })

  it('ignores healthy accounts emitted via add() (e.g. rolling deploy against an older backend)', async () => {
    let liveSubscriber!: ConnectedAccountsSubscriber
    const api = {
      subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
        liveSubscriber = subscriber
        subscriber.add(
          1,
          { displayName: 'healthy@work.com', avatar: { url: '' } },
          { displayName: 'Google', url: 'https://google.com' },
          [],
          true,
          'google',
        )
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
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
    expect(host.querySelector('a[href="/gatekeepers"]')).toBeNull()
    expect(mocks.added).toHaveLength(0)

    // Healthy add() after ready() also stays quiet.
    await act(async () => {
      liveSubscriber.add(
        2,
        { displayName: 'other@work.com', avatar: { url: '' } },
        { displayName: 'Slack', url: 'https://slack.com' },
        [],
        true,
        'slack',
      )
    })
    expect(host.querySelector('a[href="/gatekeepers"]')).toBeNull()
    expect(mocks.added).toHaveLength(0)
  })
})
