// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, ConnectedAccountsSubscriber, ConnectFlowStart } from '@gadgets/workshop-shared/api'
import { NativeConnectSession } from './features/native-app/connectSession'
import { NATIVE_AUTH_EVENT } from './features/native-app/authPopup'

const state = vi.hoisted(() => ({
  api: null as RpcStub<AuthenticatedApi> | null,
  toast: vi.fn<(toast: unknown) => void>(),
}))
vi.mock('./AuthContext', () => ({ useAuthenticatedApi: () => ({ authenticatedApi: state.api }) }))
vi.mock('./ServerConfigContext', () => ({ useSiteName: () => 'Cloudflare OS' }))
vi.mock('@cloudflare/kumo', async importOriginal => ({
  ...await importOriginal<typeof import('@cloudflare/kumo')>(),
  useKumoToastManager: () => ({ add: state.toast }),
}))
import { Route } from './routes/gatekeepers'
const GatekeepersPage = Route.options.component!
await GatekeepersPage.preload?.()
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined, container: HTMLDivElement | undefined
const authentication = {
  open: vi.fn<(id: string, url: string) => void>(), close: vi.fn<(id: string) => void>(),
}
const result = (id: string, ticket?: string) => window.dispatchEvent(new CustomEvent(NATIVE_AUTH_EVENT, { detail: { id, ticket } }))
afterEach(async () => {
  await act(async () => {
    authentication.open.mock.calls.forEach(([id]) => result(id))
    root?.unmount()
  })
  container?.remove()
  root = undefined
  state.api = null
  state.toast.mockClear()
  authentication.open.mockClear()
  authentication.close.mockClear()
  localStorage.clear()
  vi.unstubAllGlobals()
})

const renderPage = async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('location', { origin: 'https://workshop.example' })
  vi.stubGlobal('cloudflareOSNative', {
    version: 1, isAvailable: () => true, loginReady() {}, returnToInstalls() {}, authentication,
  })
  const api = {
    listAddableGatekeepers: async () => [],
    listGatekeeperVendors: async () => [{ id: 'example', description: { displayName: 'Example', url: 'https://example.com', tagline: 'Example service' }, supportedResources: [] }],
    subscribeConnectedAccounts: (subscriber: Parameters<AuthenticatedApi['subscribeConnectedAccounts']>[0]) => {
      subscriber.ready()
      return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
    },
    connectAccount: vi.fn<() => Promise<ConnectFlowStart>>(async () => ({ url: 'https://workshop.example/gatekeeper/example/connect', nonce: 'a'.repeat(64) })),
    completeConnectHandoff: vi.fn<(ticket: string, nonce: string) => Promise<void>>(async () => {}),
    onRpcBroken: () => {},
  }
  new NativeConnectSession().track(api, Promise.resolve({ type: 'user', id: 'alice', name: 'Alice' }))
  state.api = api as unknown as RpcStub<AuthenticatedApi>
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(<GatekeepersPage />))
  const vendor = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]')).find(element => element.textContent?.includes('Example'))!
  await act(async () => vendor.click())
  return api
}
const button = (text: string) => Array.from(document.body.querySelectorAll('button')).find(element => element.textContent === text)!
const cardCount = (text: string) => Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
  .filter(element => element.textContent?.includes(text)).length

describe('native connector modal cancellation', () => {
  it('lets the user cancel a dismissed auth tab and retry without waiting for expiry', async () => {
    const api = await renderPage()
    await act(async () => button('Continue to Example').click())
    const oldId = authentication.open.mock.calls[0][0]
    await act(async () => window.dispatchEvent(new Event('focus')))
    const cancel = button('Cancel connection')
    expect(cancel).toBeDefined()
    expect(cancel.disabled).toBe(false)
    await act(async () => cancel.click())
    expect(authentication.close).toHaveBeenCalledExactlyOnceWith(oldId)
    expect(button('Continue to Example').disabled).toBe(false)
    expect(state.toast).not.toHaveBeenCalled()

    await act(async () => button('Continue to Example').click())
    const newId = authentication.open.mock.calls[1][0]
    expect(newId).not.toBe(oldId)
    await act(async () => result(oldId, 'b'.repeat(64)))
    expect(api.completeConnectHandoff).not.toHaveBeenCalled()
    await act(async () => result(newId, 'c'.repeat(64)))
    expect(api.completeConnectHandoff).toHaveBeenCalledExactlyOnceWith('c'.repeat(64), 'a'.repeat(64))
    expect(document.body.textContent).not.toContain('Continue to Example')
  })

  it('cancels an open native flow when leaving the route', async () => {
    const api = await renderPage()
    await act(async () => button('Continue to Example').click())
    const id = authentication.open.mock.calls[0][0]
    await act(async () => { root!.unmount(); root = undefined })
    expect(authentication.close).toHaveBeenCalledExactlyOnceWith(id)
    await act(async () => result(id, 'b'.repeat(64)))
    expect(api.completeConnectHandoff).not.toHaveBeenCalled()
  })

  it('does not launch a late connect response after leaving the route', async () => {
    const api = await renderPage()
    let finishStart!: (flow: ConnectFlowStart) => void
    api.connectAccount.mockImplementationOnce(() => new Promise(resolve => { finishStart = resolve }))
    await act(async () => button('Continue to Example').click())
    await act(async () => { root!.unmount(); root = undefined })
    await act(async () => finishStart({ url: 'https://workshop.example/gatekeeper/example/connect', nonce: 'a'.repeat(64) }))
    expect(authentication.open).not.toHaveBeenCalled()
    expect(state.toast).not.toHaveBeenCalled()
  })
})

describe('ambient gatekeepers with resources', () => {
  // An ambient gatekeeper whose resource is created by the agent (e.g. Linux Container) is listed
  // by listGatekeeperVendors whether or not the user already has its account.
  const ambient = {
    id: 'container',
    description: { displayName: 'Linux Container', url: 'https://example.com', autoProvisionsAccount: true },
    supportedResources: [{ urlPattern: 'container://instance/*', title: 'Shell environment', connectable: false, creatable: true }],
  }
  // `connected` adds the user's account, with the empty resource list the subscription sends when
  // the account's resource lookup fails.
  const renderConnectors = async (addable: typeof ambient[], connected = false) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    state.api = {
      listAddableGatekeepers: async () => addable,
      listGatekeeperVendors: async () => [ambient],
      subscribeConnectedAccounts: (subscriber: Parameters<AuthenticatedApi['subscribeConnectedAccounts']>[0]) => {
        if (connected) subscriber.add(1, { displayName: 'Linux Container', avatar: { url: 'https://example.com/avatar.png' } }, ambient.description, [], true, ambient.id)
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
      onRpcBroken: () => {},
    } as unknown as RpcStub<AuthenticatedApi>
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(<GatekeepersPage />))
  }

  it('is not offered once its account exists', async () => {
    await renderConnectors([])
    expect(cardCount('Linux Container')).toBe(0)
  })

  it('is offered once, with its resources, while it can still be added', async () => {
    // listAddableGatekeepers carries no resources.
    await renderConnectors([{ ...ambient, supportedResources: [] }])
    expect(cardCount('Linux Container')).toBe(1)
    const card = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(element => element.textContent?.includes('Linux Container'))!
    await act(async () => card.click())
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Shell environment')
  })

  it('keeps its resources in Manage once added and hides Reconnect for ambient accounts', async () => {
    await renderConnectors([], true)
    const card = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(element => element.textContent?.includes('Linux Container'))!
    await act(async () => card.click())
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Shell environment')
    const reconnect = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent?.includes('Reconnect'))
    expect(reconnect).toBeUndefined()
  })
})

describe('reconnecting and expanding existing connections', () => {
  const google = {
    id: 'google',
    description: { displayName: 'Google', url: 'https://google.com', tagline: 'Docs and Gmail' },
    supportedResources: [],
  }
  const notion = {
    id: 'notion',
    description: { displayName: 'Notion', url: 'https://notion.so', tagline: 'Workspace pages' },
    supportedResources: [],
  }

  const renderWithAccounts = async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('location', { origin: 'https://workshop.example' })
    vi.stubGlobal('cloudflareOSNative', {
      version: 1, isAvailable: () => true, loginReady() {}, returnToInstalls() {}, authentication,
    })
    let liveSubscriber!: Parameters<AuthenticatedApi['subscribeConnectedAccounts']>[0]
    const reconnectAccount = vi.fn<(accountId: number) => Promise<ConnectFlowStart>>(async (accountId) => ({
      url: `https://workshop.example/gatekeeper/reconnect/${accountId}`,
      nonce: 'a'.repeat(64),
    }))
    const completeConnectHandoff = vi.fn<(ticket: string, nonce: string) => Promise<void>>(async () => {})
    const api = {
      listAddableGatekeepers: async () => [],
      listGatekeeperVendors: async () => [google, notion],
      subscribeConnectedAccounts: (subscriber: Parameters<AuthenticatedApi['subscribeConnectedAccounts']>[0]) => {
        liveSubscriber = subscriber
        subscriber.add(1, { displayName: 'alice@work.com', avatar: { url: '' } }, google.description, [], false, google.id)
        subscriber.add(2, { displayName: 'Notion HQ', avatar: { url: '' } }, notion.description, [], true, notion.id)
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
      reconnectAccount,
      completeConnectHandoff,
      onRpcBroken: () => {},
    }
    new NativeConnectSession().track(api, Promise.resolve({ type: 'user', id: 'alice', name: 'Alice' }))
    state.api = api as unknown as RpcStub<AuthenticatedApi>
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(<GatekeepersPage />))
    return { api, liveSubscriber }
  }

  it('surfaces expired accounts in a top Needs reconnection section with account identity intact', async () => {
    await renderWithAccounts()
    const headings = Array.from(document.body.querySelectorAll('h2')).map(h => h.textContent)
    expect(headings.slice(0, 2)).toEqual(['Needs reconnection', 'Connected'])

    const expiredCard = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('Google') && el.textContent?.includes('alice@work.com'))
    expect(expiredCard).toBeDefined()
    expect(expiredCard!.textContent).toContain('Credentials expired')
  })

  it('lets the user reconnect an expired account directly from the manage modal', async () => {
    const { api, liveSubscriber } = await renderWithAccounts()
    const expiredCard = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('alice@work.com'))!
    await act(async () => expiredCard.click())

    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('alice@work.com')
    expect(dialog.textContent).toContain('This connection has expired.')
    const reconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    expect(reconnectBtn).toBeDefined()

    await act(async () => reconnectBtn.click())
    expect(api.reconnectAccount).toHaveBeenCalledExactlyOnceWith(1)
    const flowId = authentication.open.mock.calls[0][0]
    await act(async () => result(flowId, 'b'.repeat(64)))
    expect(api.completeConnectHandoff).toHaveBeenCalledExactlyOnceWith('b'.repeat(64), 'a'.repeat(64))

    await act(async () => {
      liveSubscriber.add(1, { displayName: 'alice@work.com', avatar: { url: '' } }, google.description, [], true, google.id)
    })
    const headings = Array.from(document.body.querySelectorAll('h2')).map(h => h.textContent)
    expect(headings).not.toContain('Needs reconnection')
  })

  it('offers Reconnect on healthy OAuth accounts so users can expand access without disconnecting', async () => {
    const { api } = await renderWithAccounts()
    const healthyCard = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('Notion HQ'))!
    await act(async () => healthyCard.click())

    const dialog = document.body.querySelector('[role="dialog"]')!
    const reconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    expect(reconnectBtn).toBeDefined()

    await act(async () => reconnectBtn.click())
    expect(api.reconnectAccount).toHaveBeenCalledExactlyOnceWith(2)
  })

  it('lets the user cancel a pending native reconnect and disables grant switches while reconnecting', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('location', { origin: 'https://workshop.example' })
    vi.stubGlobal('cloudflareOSNative', {
      version: 1, isAvailable: () => true, loginReady() {}, returnToInstalls() {}, authentication,
    })
    const cloudflare = {
      id: 'cloudflare',
      description: { displayName: 'Cloudflare', url: 'https://cloudflare.com' },
      supportedResources: [
        { id: 'billing', urlPattern: 'https://dash.cloudflare.com/billing/*', title: 'Billing', description: 'Read billing', grantable: true },
        { id: 'obs', urlPattern: 'https://dash.cloudflare.com/obs/*', title: 'Workers Observability', description: 'Read logs', grantable: true },
      ],
    }
    const reconnectAccount = vi.fn<(accountId: number) => Promise<ConnectFlowStart>>(async (accountId) => ({
      url: `https://workshop.example/gatekeeper/reconnect/${accountId}`,
      nonce: 'a'.repeat(64),
    }))
    const ensureAccountResources = vi.fn<(accountId: number, ids: string[]) => Promise<ConnectFlowStart | null>>(async () => null)
    const api = {
      listAddableGatekeepers: async () => [],
      listGatekeeperVendors: async () => [cloudflare],
      subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
        subscriber.add(
          3,
          { displayName: 'cf@work.com', avatar: { url: '' }, grantedResourceTypeIds: ['billing'] },
          cloudflare.description,
          cloudflare.supportedResources,
          true,
          cloudflare.id,
        )
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
      reconnectAccount,
      ensureAccountResources,
      completeConnectHandoff: vi.fn<(ticket: string, nonce: string) => Promise<void>>(async () => {}),
    } as unknown as RpcStub<AuthenticatedApi>
    state.api = api
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    await act(async () => root!.render(<GatekeepersPage />))

    const card = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('cf@work.com'))!
    await act(async () => card.click())

    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('To add permissions, enable resources above.')

    const reconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    await act(async () => reconnectBtn.click())

    // While reconnect is pending, grant switches are disabled and Cancel reconnect is available.
    const obsSwitch = dialog.querySelector<HTMLElement>('[aria-label="Grant Workers Observability"]')!
    expect(obsSwitch.getAttribute('aria-disabled') === 'true' || obsSwitch.hasAttribute('disabled')).toBe(true)

    const cancelBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Cancel reconnect')!
    expect(cancelBtn).toBeDefined()
    await act(async () => cancelBtn.click())

    // After cancelling, Close is re-enabled and retrying Reconnect works (old popup was closed).
    const closeBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Close')!
    expect(closeBtn.disabled).toBe(false)
    expect(ensureAccountResources).not.toHaveBeenCalled()
    expect(authentication.close).toHaveBeenCalledTimes(1)

    const retryReconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    await act(async () => retryReconnectBtn.click())
    expect(reconnectAccount).toHaveBeenCalledTimes(2)
    const secondCancelBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Cancel reconnect')
    expect(secondCancelBtn).toBeDefined()
  })

  it('blocks Reconnect while a resource grant is in flight across close/reopen and disables Continue while reconnecting', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('location', { origin: 'https://workshop.example' })
    vi.stubGlobal('cloudflareOSNative', {
      version: 1, isAvailable: () => true, loginReady() {}, returnToInstalls() {}, authentication,
    })
    const cloudflare = {
      id: 'cloudflare',
      description: { displayName: 'Cloudflare', url: 'https://cloudflare.com' },
      supportedResources: [
        { id: 'billing', urlPattern: 'https://dash.cloudflare.com/billing/*', title: 'Billing', description: 'Read billing', grantable: true },
        { id: 'obs', urlPattern: 'https://dash.cloudflare.com/obs/*', title: 'Workers Observability', description: 'Read logs', grantable: true },
      ],
    }
    let resolveGrant!: (flow: ConnectFlowStart | null) => void
    const ensureAccountResources = vi.fn<(accountId: number, ids: string[]) => Promise<ConnectFlowStart | null>>(
      () => new Promise((r) => { resolveGrant = r }),
    )
    const reconnectAccount = vi.fn<(accountId: number) => Promise<ConnectFlowStart>>(async (accountId) => ({
      url: `https://workshop.example/gatekeeper/reconnect/${accountId}`,
      nonce: 'a'.repeat(64),
    }))
    const api = {
      listAddableGatekeepers: async () => [],
      listGatekeeperVendors: async () => [cloudflare],
      subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
        subscriber.add(
          3,
          { displayName: 'cf@work.com', avatar: { url: '' }, grantedResourceTypeIds: ['billing'] },
          cloudflare.description,
          cloudflare.supportedResources,
          true,
          cloudflare.id,
        )
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
      reconnectAccount,
      ensureAccountResources,
      completeConnectHandoff: vi.fn<(ticket: string, nonce: string) => Promise<void>>(async () => {}),
    } as unknown as RpcStub<AuthenticatedApi>
    state.api = api
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    await act(async () => root!.render(<GatekeepersPage />))

    const openCard = () => Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('cf@work.com'))!
    await act(async () => openCard().click())

    // Toggle Workers Observability and start the grant RPC (held open).
    let dialog = document.body.querySelector('[role="dialog"]')!
    const obsSwitch = dialog.querySelector<HTMLElement>('[aria-label="Grant Workers Observability"]')!
    await act(async () => obsSwitch.click())
    const continueBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Continue to Cloudflare'))!
    await act(async () => continueBtn.click())
    expect(ensureAccountResources).toHaveBeenCalledExactlyOnceWith(3, ['obs'])

    // Close and reopen Manage while the grant RPC is still pending: Reconnect stays disabled.
    const closeIcon = dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]')!
    await act(async () => closeIcon.click())
    await act(async () => openCard().click())
    dialog = document.body.querySelector('[role="dialog"]')!
    const reconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    expect(reconnectBtn.disabled).toBe(true)
    await act(async () => reconnectBtn.click())
    expect(reconnectAccount).not.toHaveBeenCalled()

    // Finish the grant RPC so Reconnect becomes enabled again.
    await act(async () => resolveGrant(null))
    expect(reconnectBtn.disabled).toBe(false)
  })

  it('keeps the second reconnect busy and cancellable when a slow first reconnectAccount() resolves later', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('location', { origin: 'https://workshop.example' })
    vi.stubGlobal('cloudflareOSNative', {
      version: 1, isAvailable: () => true, loginReady() {}, returnToInstalls() {}, authentication,
    })
    let resolveFirst!: (flow: ConnectFlowStart) => void
    const reconnectAccount = vi.fn<(accountId: number) => Promise<ConnectFlowStart>>()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r }))
      .mockImplementationOnce(async (accountId) => ({
        url: `https://workshop.example/gatekeeper/reconnect/${accountId}`,
        nonce: 'b'.repeat(64),
      }))
    const api = {
      listAddableGatekeepers: async () => [],
      listGatekeeperVendors: async () => [google, notion],
      subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
        subscriber.add(1, { displayName: 'alice@work.com', avatar: { url: '' } }, google.description, [], false, google.id)
        subscriber.add(2, { displayName: 'Notion HQ', avatar: { url: '' } }, notion.description, [], true, notion.id)
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
      reconnectAccount,
      completeConnectHandoff: vi.fn<(ticket: string, nonce: string) => Promise<void>>(async () => {}),
    } as unknown as RpcStub<AuthenticatedApi>
    state.api = api
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    await act(async () => root!.render(<GatekeepersPage />))

    // Start slow reconnect #1 from Google's expired card.
    const cardReconnectBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    await act(async () => cardReconnectBtn.click())

    // Open Notion's Manage dialog and start reconnect #2.
    const healthyCard = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('Notion HQ'))!
    await act(async () => healthyCard.click())
    const dialog = document.body.querySelector('[role="dialog"]')!
    const modalReconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    await act(async () => modalReconnectBtn.click())

    // Now let slow reconnect #1's RPC resolve late: it must NOT open a popup or clear #2's state.
    await act(async () => resolveFirst({
      url: 'https://workshop.example/gatekeeper/reconnect/1',
      nonce: 'a'.repeat(64),
    }))
    expect(authentication.open).toHaveBeenCalledTimes(1)
    const cancelBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Cancel reconnect')
    expect(cancelBtn).toBeDefined()
    const disconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Disconnect')!
    expect(disconnectBtn.disabled).toBe(true)
  })

  it('hides Reconnect for user-connected gatekeepers with supportsReconnect: false (e.g. Email)', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const email = {
      id: 'email',
      description: { displayName: 'Email', url: 'https://email.example', supportsReconnect: false },
      supportedResources: [],
    }
    const api = {
      listAddableGatekeepers: async () => [],
      listGatekeeperVendors: async () => [email],
      subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
        subscriber.add(
          4,
          { displayName: 'inbox@example.com', avatar: { url: '' } },
          email.description,
          [],
          true,
          email.id,
        )
        subscriber.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]() {} })
      },
      reconnectAccount: vi.fn<() => Promise<ConnectFlowStart>>(),
    } as unknown as RpcStub<AuthenticatedApi>
    state.api = api
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    await act(async () => root!.render(<GatekeepersPage />))

    const card = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('inbox@example.com'))!
    await act(async () => card.click())

    const dialog = document.body.querySelector('[role="dialog"]')!
    const reconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')
    expect(reconnectBtn).toBeUndefined()
    expect(dialog.textContent).not.toContain('re-authorize')
  })

  it('keeps a newer native reconnect busy and cancellable when it supersedes an earlier reconnect', async () => {
    await renderWithAccounts()
    // Start reconnect #1 from the expired Google card without completing it.
    const cardReconnectBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    await act(async () => cardReconnectBtn.click())

    // Open Notion's Manage dialog and start reconnect #2, which aborts #1.
    const healthyCard = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('Notion HQ'))!
    await act(async () => healthyCard.click())

    const dialog = document.body.querySelector('[role="dialog"]')!
    const modalReconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Reconnect')!
    await act(async () => modalReconnectBtn.click())

    // Reconnect #1's finally must NOT clear #2's busy/cancel state.
    const cancelBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Cancel reconnect')
    expect(cancelBtn).toBeDefined()
    const disconnectBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Disconnect')!
    expect(disconnectBtn.disabled).toBe(true)
  })

  it('restores keyboard focus to the account card when closing Manage after it moves to Connected', async () => {
    const { liveSubscriber } = await renderWithAccounts()
    // Open and close Notion first (reproduces Kumo handing focus back to an older trigger).
    const notionCard = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('Notion HQ'))!
    await act(async () => {
      notionCard.focus()
      notionCard.click()
    })
    let dialog = document.body.querySelector('[role="dialog"]')!
    await act(async () => {
      Array.from(dialog.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Close')!.click()
    })

    // Now open Google's expired card, deliver a healthy update (moving it to Connected), and close.
    const expiredCard = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('alice@work.com'))!
    await act(async () => {
      expiredCard.focus()
      expiredCard.click()
    })

    await act(async () => {
      liveSubscriber.add(1, { displayName: 'alice@work.com', avatar: { url: '' } }, google.description, [], true, google.id)
    })

    dialog = document.body.querySelector('[role="dialog"]')!
    const closeBtn = Array.from(dialog.querySelectorAll('button'))
      .find(b => b.textContent?.trim() === 'Close')!
    await act(async () => {
      closeBtn.focus()
      closeBtn.click()
      await new Promise((r) => requestAnimationFrame(r))
    })

    const movedCard = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]'))
      .find(el => el.textContent?.includes('alice@work.com'))!
    expect(document.activeElement).toBe(movedCard)
  })
})
