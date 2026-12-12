// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type {
  AiChatAuthorInfo, AuthenticatedApi, ConnectedAccountsSubscriber, ConnectFlowStart, ModelKind,
  ServerConfig,
} from '@gadgets/workshop-shared/api'
import type { SupportedResource } from '@gadgets/workshop-shared/gatekeeper'
import { AuthPopupCancelledError } from './features/native-app/authPopup'
import { ServerConfigContext, ServerConfigRefreshContext } from './ServerConfigContext'

const testState = vi.hoisted(() => ({
  /** The confirmed signed-in user, if any. */
  userId: undefined as string | undefined,
  /** Whether the user is a deployment admin. */
  isAdmin: false,
  /** The chat models offered, in place of the one the tests otherwise share. */
  chatModels: null as AiChatAuthorInfo[] | null,
  /** The decision models offered, likewise. */
  decisionModels: null as AiChatAuthorInfo[] | null,
  /** Holds every read of the models until it settles, where set. */
  modelsRead: null as Promise<void> | null,
  authenticatedApi: null as RpcStub<AuthenticatedApi> | null,
  readinessEvents: [] as (boolean | null)[],
  ready: null as boolean | null,
  collectedUrl: 'https://catalog.example.com/',
  toasts: [] as { title: string, variant: string }[],
  frameKeys: [] as number[],
  ensureResources: null as ((patterns: string[]) => Promise<boolean>) | null,
  configurator: null as {
    acceptedResourceUrlPatterns: readonly string[]
    initialResourceUrl?: string
    resourceUrlPattern?: string
  } | null,
}))

const { openConnectWindow } = vi.hoisted(() => ({
  openConnectWindow: vi.fn<(flow: ConnectFlowStart, api: unknown) => Promise<'opened' | 'connected'>>(),
}))

vi.mock('@cloudflare/kumo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cloudflare/kumo')>()),
  useKumoToastManager: () => ({
    add: (toast: { title: string, variant: string }) => { testState.toasts.push(toast) },
  }),
}))

vi.mock('./connectHandoff', () => ({ openConnectWindow }))

vi.mock('./AuthContext', () => ({
  useAuthenticatedApi: () => ({
    authenticatedApi: testState.authenticatedApi,
    currentUser: testState.userId === undefined ? null : { type: 'user', id: testState.userId, name: 'Alice' },
    isCurrentUserConfirmed: testState.userId !== undefined,
    isAdmin: testState.isAdmin,
  }),
}))

vi.mock('./ResourceConfiguratorHost', async () => {
  const { useEffect } = await import('react')

  const ResourceConfiguratorHost = ({
    frame,
    frameKey,
    loading,
    disabled,
    acceptedResourceUrlPatterns,
    initialResourceUrl,
    resourceUrlPattern,
    onCollectResourceUrlChange,
    onSelectionReadyChange,
    onEnsureResources,
  }: {
    frame: object | null
    frameKey: number | null
    loading: boolean
    disabled: boolean
    acceptedResourceUrlPatterns: readonly string[]
    initialResourceUrl?: string
    resourceUrlPattern?: string
    onCollectResourceUrlChange?: (collect: (() => Promise<string>) | null) => void
    onSelectionReadyChange?: (ready: boolean | null) => void
    onEnsureResources?: (patterns: string[]) => Promise<boolean>
  }) => {
    useEffect(() => {
      testState.configurator = { acceptedResourceUrlPatterns, initialResourceUrl, resourceUrlPattern }
    }, [acceptedResourceUrlPatterns, initialResourceUrl, resourceUrlPattern])
    const mounted = Boolean(frame && !loading && !disabled)
    useEffect(() => {
      testState.ensureResources = mounted ? onEnsureResources ?? null : null
    }, [mounted, onEnsureResources])
    // The real host keys its iframe by frameKey, so a new key is a restarted configurator.
    useEffect(() => {
      if (mounted && frameKey !== null) testState.frameKeys.push(frameKey)
    }, [mounted, frameKey])
    useEffect(() => {
      if (!mounted) return
      onCollectResourceUrlChange?.(() => Promise.resolve(testState.collectedUrl))
      testState.readinessEvents.push(testState.ready)
      onSelectionReadyChange?.(testState.ready)
      return () => onCollectResourceUrlChange?.(null)
    }, [mounted, onCollectResourceUrlChange, onSelectionReadyChange])
    return mounted ? <div data-testid="resource-configurator" /> : null
  }

  return { default: ResourceConfiguratorHost }
})

import GatekeeperModal from './GatekeeperModal'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const RESOURCE = {
  urlPattern: 'https://catalog.example.com/*',
  title: 'Service catalog',
  description: 'Example service catalog',
}

function subscription() {
  return Object.assign(Promise.resolve({ [Symbol.dispose]() {} }), {
    [Symbol.dispose]() {},
  })
}

const IMPORT_GRANT = 'https://catalog.example.com/import'

const CHAT_MODEL: AiChatAuthorInfo = { type: 'agent', id: 'chat-model', name: 'Chat model' }
const DECISION_MODEL: AiChatAuthorInfo = { type: 'agent', id: 'decision-model', name: 'Decision model' }

const VENDOR = { displayName: 'Service catalog', url: 'https://catalog.example.com/' }

function accountDescription(id: number, grantedResourceUrlPatterns?: string[]) {
  return {
    displayName: `Catalog account ${id}`,
    avatar: { url: 'https://catalog.example.com/avatar' },
    grantedResourceUrlPatterns,
  }
}

const api = vi.hoisted(() => ({
  subscriber: null as ConnectedAccountsSubscriber | null,
  startResourceConfigurator: vi.fn<(accountId: number, resourceUrlPattern: string) => Promise<object>>(),
  ensureAccountResources: vi.fn<(accountId: number, patterns: string[]) => Promise<ConnectFlowStart | null>>(),
}))

function authenticatedApi({ resource = RESOURCE, otherResources = [], accountIds = [1], accountResources, granted }: {
  resource?: SupportedResource | null
  otherResources?: SupportedResource[]
  accountIds?: number[]
  accountResources?: Record<number, SupportedResource[]>
  granted?: string[]
} = {}): RpcStub<AuthenticatedApi> {
  const resources = [...(resource ? [resource] : []), ...otherResources]
  api.startResourceConfigurator.mockImplementation(async () => ({
    iframeHtml: '<!doctype html>',
    ui: { [Symbol.dispose]() {} },
  }))
  return {
    listModels: async (kind?: ModelKind) => {
      await testState.modelsRead
      return kind === 'decision' ? testState.decisionModels ?? [DECISION_MODEL] : testState.chatModels ?? [CHAT_MODEL]
    },
    listGatekeeperVendors: async () => [{
      id: 'catalog',
      description: VENDOR,
      supportedResources: resources,
    }],
    subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber) => {
      api.subscriber = subscriber
      for (const id of accountIds) {
        subscriber.add(id, accountDescription(id, granted), VENDOR,
          accountResources?.[id] ?? resources, true, 'catalog')
      }
      subscriber.ready()
      return subscription()
    },
    startResourceConfigurator: api.startResourceConfigurator,
    ensureAccountResources: api.ensureAccountResources,
  } as unknown as RpcStub<AuthenticatedApi>
}

let root: Root | undefined
let container: HTMLDivElement | undefined

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  testState.authenticatedApi = null
  testState.userId = undefined
  testState.isAdmin = false
  testState.chatModels = null
  testState.decisionModels = null
  testState.modelsRead = null
  localStorage.clear()
  testState.readinessEvents = []
  testState.ready = null
  testState.collectedUrl = 'https://catalog.example.com/'
  testState.toasts = []
  testState.frameKeys = []
  testState.ensureResources = null
  api.subscriber = null
  api.startResourceConfigurator.mockReset()
  api.ensureAccountResources.mockReset()
  openConnectWindow.mockReset()
  testState.configurator = null
  vi.unstubAllGlobals()
})

async function renderModal(props: Partial<ComponentProps<typeof GatekeeperModal>> = {},
  apiOptions: Parameters<typeof authenticatedApi>[0] = {}) {
  testState.authenticatedApi = authenticatedApi(apiOptions)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)

  await act(async () => root!.render(
    <ServerConfigContext.Provider value={{ adminConnectionEnabled: true } as ServerConfig}>
      <GatekeeperModal
        open
        onClose={() => {}}
        getOverseer={() => { throw new Error('not called') }}
        onCreated={() => Promise.resolve()}
        {...props}
      />
    </ServerConfigContext.Provider>))
}

describe('GatekeeperModal configurator readiness', () => {
  it('does not offer a creation-only type as an existing-resource picker', async () => {
    await renderModal({}, { resource: { ...RESOURCE, connectable: false, creatable: true } })
    expect(document.body.querySelector('[aria-controls="connection-group-panel-vendor:catalog"]'))
      .toBeNull()
    expect(api.startResourceConfigurator).not.toHaveBeenCalled()
  })

  it('keeps Add connection disabled for a lifecycle null readiness event', async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: RESOURCE.urlPattern })

    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="resource-configurator"]')).not.toBeNull()
      expect(testState.readinessEvents).toEqual([null])
    })

    const addConnection = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent === 'Add connection')!
    expect(addConnection.disabled).toBe(true)
  })
})

describe('GatekeeperModal grouped resource types', () => {
  const CATALOG = {
    urlPattern: 'https://catalog.example.com/:path+',
    title: 'Whole catalog',
    description: 'Every service',
    grantable: true,
  }
  const SERVICE = {
    urlPattern: 'https://catalog.example.com/services/:id',
    title: 'Service',
    description: 'One service',
    grantable: true,
    groupedWith: CATALOG.urlPattern,
  }
  // The catalog's pattern also matches a service's URL, as a GitLab project's matches a merge
  // request's, so the vendor declares the more specific type first: resolving a URL takes the first
  // match.
  const GROUPED = { resource: SERVICE, otherResources: [CATALOG] }
  const BOTH_GRANTED = [CATALOG.urlPattern, SERVICE.urlPattern]

  const buttons = () => Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
  const buttonLabels = () => buttons().map(button => button.textContent)
  const button = (label: string) => buttons().find(candidate => candidate.textContent === label)!

  it('lists grouped types as one card', async () => {
    await renderModal({}, { ...GROUPED, granted: BOTH_GRANTED })
    await vi.waitFor(() => {
      expect(document.body.querySelector('[aria-controls="connection-group-panel-vendor:catalog"]')).not.toBeNull()
    })
    await act(async () => document.body.querySelector<HTMLButtonElement>(
      '[aria-controls="connection-group-panel-vendor:catalog"]')!.click())

    expect(Array.from(document.getElementById('connection-group-panel-vendor:catalog')!
      .querySelectorAll('button p:first-child'), title => title.textContent)).toEqual([CATALOG.title])
  })

  // The agent asked for a service, so the card that picks services opens on it, while the user may
  // still choose anything the card offers.
  it('opens an agent request for a grouped type on its card, pre-filled', async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
    const initialResourceUrl = 'https://catalog.example.com/services/s1'
    await renderModal(
      { initialVendorId: 'catalog', initialResourceUrl, initialResourceUrlPattern: SERVICE.urlPattern },
      { ...GROUPED, granted: BOTH_GRANTED },
    )

    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="resource-configurator"]')).not.toBeNull()
    })
    expect(api.startResourceConfigurator.mock.calls).toEqual([[1, CATALOG.urlPattern]])
    expect(testState.configurator).toEqual({
      acceptedResourceUrlPatterns: [SERVICE.urlPattern, CATALOG.urlPattern],
      initialResourceUrl,
      resourceUrlPattern: SERVICE.urlPattern,
    })
  })

  it.each(['creation-only', 'absent'])(
    'connects a grouped sibling when its account makes the lead %s', async lead => {
      stubResizeObserver()
      testState.ready = true
      testState.collectedUrl = 'https://catalog.example.com/services/s1'
      const getOverseer = vi.fn<ComponentProps<typeof GatekeeperModal>['getOverseer']>(
        () => { throw new Error('Reached workspace') })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      await renderModal({
        initialVendorId: 'catalog', initialResourceUrl: testState.collectedUrl,
        initialResourceUrlPattern: SERVICE.urlPattern, getOverseer,
      }, {
        ...GROUPED, granted: [SERVICE.urlPattern],
        accountResources: { 1: [SERVICE,
          ...(lead === 'creation-only' ? [{ ...CATALOG, connectable: false, creatable: true }] : [])] },
      })

      await vi.waitFor(() => expect(button('Add connection').disabled).toBe(false))
      expect(api.startResourceConfigurator).toHaveBeenCalledExactlyOnceWith(1, SERVICE.urlPattern)
      expect(testState.configurator).toEqual({
        acceptedResourceUrlPatterns: [SERVICE.urlPattern],
        initialResourceUrl: testState.collectedUrl, resourceUrlPattern: SERVICE.urlPattern,
      })
      expect(buttonLabels()).not.toContain('Grant access')
      await act(async () => button('Add connection').click())
      expect(getOverseer).toHaveBeenCalledOnce()
    },
  )

  it.each([false, true])('requests only connectable account group members (IDs=%s)', async ids => {
    stubResizeObserver()
    api.ensureAccountResources.mockResolvedValue(null)
    const service = { ...SERVICE, id: ids ? 'service' : undefined,
      groupedWith: ids ? 'catalog' : SERVICE.groupedWith }
    const catalog = { ...CATALOG, id: ids ? 'catalog' : undefined }
    const selector = ids ? 'service' : SERVICE.urlPattern
    const accountResources = [service, { ...catalog, connectable: false, creatable: true }]
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: SERVICE.urlPattern }, {
      resource: service, otherResources: [catalog], granted: [], accountResources: { 1: accountResources },
    })

    await vi.waitFor(() => expect(buttonLabels()).toContain('Grant access'))
    expect(api.startResourceConfigurator).not.toHaveBeenCalled()
    await act(async () => button('Grant access').click())
    expect(api.ensureAccountResources).toHaveBeenCalledExactlyOnceWith(1, [selector])

    await act(async () => api.subscriber!.add(1, accountDescription(1, [SERVICE.urlPattern]),
      VENDOR, accountResources, true, 'catalog'))
    await vi.waitFor(() => expect(testState.frameKeys).toHaveLength(1))
    expect(api.startResourceConfigurator).toHaveBeenCalledExactlyOnceWith(1, selector)
    expect(testState.configurator?.acceptedResourceUrlPatterns).toEqual([SERVICE.urlPattern])
    expect(buttonLabels()).not.toContain('Grant access')
  })

  it('excludes a creation-only sibling even if the account retains its old grant', async () => {
    stubResizeObserver()
    testState.ready = true
    testState.collectedUrl = 'https://catalog.example.com/services/s1'
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: CATALOG.urlPattern }, {
      ...GROUPED, granted: BOTH_GRANTED,
      accountResources: { 1: [{ ...SERVICE, connectable: false, creatable: true }, CATALOG] },
    })

    await vi.waitFor(() => expect(button('Add connection').disabled).toBe(false))
    expect(testState.configurator?.acceptedResourceUrlPatterns).toEqual([CATALOG.urlPattern])
    await act(async () => button('Add connection').click())
    expect(testState.toasts).toEqual([{
      title: 'This account does not support connecting Service.', variant: 'error',
    }])
  })

  it('restarts on a supported sibling when an account stops connecting the lead', async () => {
    stubResizeObserver()
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: CATALOG.urlPattern }, {
      ...GROUPED, granted: BOTH_GRANTED,
    })
    await vi.waitFor(() => expect(testState.frameKeys).toHaveLength(1))
    expect(api.startResourceConfigurator).toHaveBeenLastCalledWith(1, CATALOG.urlPattern)

    await act(async () => api.subscriber!.add(1, accountDescription(1, BOTH_GRANTED), VENDOR,
      [SERVICE, { ...CATALOG, connectable: false, creatable: true }], true, 'catalog'))

    await vi.waitFor(() => expect(testState.frameKeys).toHaveLength(2))
    expect(api.startResourceConfigurator.mock.calls).toEqual([
      [1, CATALOG.urlPattern], [1, SERVICE.urlPattern],
    ])
    expect(testState.configurator?.acceptedResourceUrlPatterns).toEqual([SERVICE.urlPattern])
  })

  it('asks an account holding none of a card\'s types for all of them before the configurator opens', async () => {
    stubResizeObserver()
    api.ensureAccountResources.mockResolvedValue(null)
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: CATALOG.urlPattern }, {
      ...GROUPED,
      granted: [],
    })

    await vi.waitFor(() => expect(buttonLabels()).toContain('Grant access'))
    expect(document.body.querySelector('[data-testid="resource-configurator"]')).toBeNull()
    await act(async () => button('Grant access').click())
    expect(api.ensureAccountResources.mock.calls).toEqual([[1, [SERVICE.urlPattern, CATALOG.urlPattern]]])
  })

  // Grouping grants nothing: an account that granted the catalog before services joined its card
  // keeps connecting the catalog, and is asked for services only when it wants them.
  it('offers an account the grouped types it has granted, asks for the rest, then offers them too', async () => {
    stubResizeObserver()
    api.ensureAccountResources.mockResolvedValue(null)
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: CATALOG.urlPattern }, {
      ...GROUPED,
      granted: [CATALOG.urlPattern],
    })

    await vi.waitFor(() => expect(testState.frameKeys).toHaveLength(1))
    expect(testState.configurator?.acceptedResourceUrlPatterns).toEqual([CATALOG.urlPattern])
    await act(async () => button('Grant access').click())
    expect(api.ensureAccountResources.mock.calls).toEqual([[1, [SERVICE.urlPattern]]])

    await act(async () => api.subscriber!.add(
      1, accountDescription(1, BOTH_GRANTED), VENDOR, [SERVICE, CATALOG], true, 'catalog'))
    await vi.waitFor(() => expect(testState.frameKeys).toHaveLength(2))
    expect(testState.configurator?.acceptedResourceUrlPatterns).toEqual([SERVICE.urlPattern, CATALOG.urlPattern])
  })

  // A type that isn't separately grantable is covered by the account's connection, so the card
  // offers it without waiting for the types that are.
  it('offers a card\'s type that isn\'t separately grantable before its grantable types are granted', async () => {
    stubResizeObserver()
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: CATALOG.urlPattern }, {
      resource: SERVICE,
      otherResources: [{ ...CATALOG, grantable: false }],
      granted: [],
    })

    await vi.waitFor(() => expect(testState.frameKeys).toHaveLength(1))
    expect(testState.configurator?.acceptedResourceUrlPatterns).toEqual([CATALOG.urlPattern])
    expect(buttonLabels()).toContain('Grant access')
  })

  // A configurator should offer only the types the account holds; one that returns another anyway
  // does not get it connected.
  it('refuses to connect a grouped type the account has not granted', async () => {
    stubResizeObserver()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    testState.ready = true
    testState.collectedUrl = 'https://catalog.example.com/services/s1'
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: CATALOG.urlPattern }, {
      ...GROUPED,
      granted: [CATALOG.urlPattern],
    })

    await vi.waitFor(() => expect(button('Add connection').disabled).toBe(false))
    await act(async () => button('Add connection').click())
    expect(testState.toasts).toEqual([{ title: 'Grant access to Service to connect it.', variant: 'error' }])
  })

  // A URL no narrower type names binds the whole-instance catch-all, which the check must see too.
  it('refuses to connect a grouped catch-all type the account has not granted', async () => {
    stubResizeObserver()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    testState.ready = true
    testState.collectedUrl = 'https://catalog.example.com/'
    const wholeInstance = { ...CATALOG, urlPattern: 'https://*' }
    await renderModal({ initialVendorId: 'catalog', initialResourceUrlPattern: wholeInstance.urlPattern }, {
      resource: { ...SERVICE, groupedWith: wholeInstance.urlPattern },
      otherResources: [wholeInstance],
      granted: [SERVICE.urlPattern],
    })

    await vi.waitFor(() => expect(button('Add connection').disabled).toBe(false))
    await act(async () => button('Add connection').click())
    expect(testState.toasts).toEqual([{ title: 'Grant access to Whole catalog to connect it.', variant: 'error' }])
  })

  it('finds a grouped card by searching for any type on it', async () => {
    await renderModal({}, {
      resource: { ...SERVICE, title: 'Pipeline', description: 'One pipeline' },
      otherResources: [CATALOG],
      granted: BOTH_GRANTED,
    })
    const search = await vi.waitFor(() =>
      document.body.querySelector<HTMLInputElement>('input[placeholder="Search services, apps, data sources..."]')!)

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'pipeline')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(Array.from(document.body.querySelectorAll('button p:first-child'), title => title.textContent))
      .toEqual([CATALOG.title])
  })
})

describe('GatekeeperModal admin connection', () => {
  const offered = () => document.body.textContent?.includes('Deployment admin') ?? false

  it.each([
    { isAdmin: true, ownsWorkspace: true, shown: true },
    { isAdmin: true, ownsWorkspace: false, shown: false },
    { isAdmin: false, ownsWorkspace: true, shown: false },
  ])('is offered only to an owner who is a deployment admin: $isAdmin, $ownsWorkspace',
    async ({ isAdmin, ownsWorkspace, shown }) => {
      testState.isAdmin = isAdmin
      await renderModal({ ownsWorkspace })
      await vi.waitFor(() => expect(document.body.textContent).toContain('Service catalog'))
      expect(offered()).toBe(shown)
    })

  it.each([
    { isAdmin: true, ownsWorkspace: true, refreshes: 1 },
    { isAdmin: true, ownsWorkspace: false, refreshes: 0 },
    { isAdmin: false, ownsWorkspace: true, refreshes: 0 },
  ])('reads the deployment\'s switch again as it opens, only when it could offer it: $isAdmin, $ownsWorkspace',
    async ({ isAdmin, ownsWorkspace, refreshes }) => {
      testState.isAdmin = isAdmin
      testState.authenticatedApi = authenticatedApi({})
      const refresh = vi.fn<() => void>()
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      const modal = (open: boolean) => (
        <ServerConfigRefreshContext.Provider value={refresh}>
          <GatekeeperModal open={open} ownsWorkspace={ownsWorkspace} onClose={() => {}}
            onCreated={() => Promise.resolve()} getOverseer={() => { throw new Error('not called') }} />
        </ServerConfigRefreshContext.Provider>)
      await act(async () => root!.render(modal(false)))
      expect(refresh).not.toHaveBeenCalled()
      await act(async () => root!.render(modal(true)))
      expect(refresh).toHaveBeenCalledTimes(refreshes)
    })

  it.each([
    { config: { adminConnectionEnabled: false }, why: 'turned off' },
    { config: {}, why: 'from a backend without it' },
    { config: null, why: 'not read yet' },
  ])('is left out while the deployment\'s config is $why', async ({ config }) => {
    testState.isAdmin = true
    testState.authenticatedApi = authenticatedApi({})
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root!.render(
      <ServerConfigContext.Provider value={config as ServerConfig | null}>
        <GatekeeperModal open ownsWorkspace onClose={() => {}} onCreated={() => Promise.resolve()}
          getOverseer={() => { throw new Error('not called') }} />
      </ServerConfigContext.Provider>))
    await vi.waitFor(() => expect(document.body.textContent).toContain('Service catalog'))
    expect(offered()).toBe(false)
  })

  it.each([
    { feedbackReports: true, says: true },
    { feedbackReports: undefined, says: false },
  ])('says it reads feedback reports and asks to write to them only while the deployment takes them: $feedbackReports',
    async ({ feedbackReports, says }) => {
      testState.isAdmin = true
      testState.authenticatedApi = authenticatedApi({})
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      const config = { adminConnectionEnabled: true, ...(feedbackReports && { feedbackReports }) } as ServerConfig
      await act(async () => root!.render(
        <ServerConfigContext.Provider value={config}>
          <GatekeeperModal open ownsWorkspace onClose={() => {}} onCreated={() => Promise.resolve()}
            getOverseer={() => { throw new Error('not called') }} />
        </ServerConfigContext.Provider>))
      await vi.waitFor(() => expect(offered()).toBe(true))
      expect(document.body.textContent?.includes('its feedback reports with their admins-only notes')).toBe(says)
      expect(document.body.textContent?.includes('ask to reply to a report')).toBe(says)
    })

  it('opens on the admin connection when asked and adds it through the overseer', async () => {
    testState.isAdmin = true
    const gatekeeper = { [Symbol.dispose]() {} }
    const newAdminGatekeeper = vi.fn<() => Promise<typeof gatekeeper>>(() =>
      Object.assign(Promise.resolve(gatekeeper), { getId: () => Promise.resolve(7) }))
    const onCreated = vi.fn<(gk: unknown, id: number) => Promise<void>>(() => Promise.resolve())
    await renderModal({
      ownsWorkspace: true,
      initialVendorId: 'deployment-admin',
      getOverseer: () => ({ newAdminGatekeeper }) as never,
      onCreated,
    })
    const create = await vi.waitFor(() => {
      const button = [...document.body.querySelectorAll('button')]
        .find(candidate => candidate.textContent === 'Create connection')
      expect(button).toBeDefined()
      return button!
    })
    expect(document.body.querySelector('h2')?.textContent ?? document.body.textContent)
      .toContain('Deployment admin')

    await act(async () => create.click())

    expect(newAdminGatekeeper).toHaveBeenCalledTimes(1)
    expect(onCreated).toHaveBeenCalledWith(gatekeeper, 7)
  })
})

describe('GatekeeperModal agent spawner request', () => {
  // The chat's accept flow keeps the modal mounted and opens it for each request.
  it('opens on the Agent form when reopened for an agent spawner request', async () => {
    testState.authenticatedApi = authenticatedApi()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const render = (open: boolean) => act(async () => root!.render(<GatekeeperModal
      open={open}
      onClose={() => {}}
      getOverseer={() => { throw new Error('not called') }}
      onCreated={() => Promise.resolve()}
      initialVendorId={open ? 'agent-spawner' : undefined}
    />))

    await render(false)
    await render(true)

    await vi.waitFor(() => {
      expect(document.body.querySelector('[aria-label="Agent display name"]')).not.toBeNull()
    })
  })

  // The user is unconfirmed while a dropped connection is re-established, which the modal can be
  // open across.
  it("starts the Agent form on the user's remembered model once they are confirmed", async () => {
    testState.authenticatedApi = authenticatedApi()
    testState.chatModels = [CHAT_MODEL, { type: 'agent', id: 'other-model', name: 'Other model' }]
    localStorage.setItem('lastSelectedModel:alice', 'other-model')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const render = () => act(async () => root!.render(<GatekeeperModal
      open
      onClose={() => {}}
      getOverseer={() => { throw new Error('not called') }}
      onCreated={() => Promise.resolve()}
      initialVendorId="agent-spawner"
    />))
    const picker = () => document.body.querySelector('[aria-label="Agent model"]')

    await render()
    await vi.waitFor(() => expect(picker()?.textContent).toContain('Chat model'))

    testState.userId = 'alice'
    await render()

    expect(picker()?.textContent).toContain('Other model')
  })
})

describe('GatekeeperModal agent spawner edit', () => {
  // Sent only once changed, so an editor opened before another session turned web access off
  // can't turn it back on.
  const editSpawner = (onSave: (config: unknown, bindingName: string) => Promise<void>) => renderModal({
    editMode: {
      kind: 'agentSpawner', bindingName: 'INVESTIGATOR', displayName: 'Investigator', modelId: null,
      envRows: [], webAccess: true, onSave,
    },
  })
  const save = () => [...document.body.querySelectorAll('button')]
    .find(button => button.textContent === 'Save changes')!

  it('leaves Web access out of a save that did not change it', async () => {
    const onSave = vi.fn<(config: unknown, bindingName: string) => Promise<void>>(async () => {})
    await editSpawner(onSave)

    await act(async () => save().click())

    expect(onSave).toHaveBeenCalledWith({ displayName: 'Investigator', modelId: null, env: {} }, 'INVESTIGATOR')
  })

  it('sends Web access once the user changes it', async () => {
    const onSave = vi.fn<(config: unknown, bindingName: string) => Promise<void>>(async () => {})
    await editSpawner(onSave)
    const label = [...document.body.querySelectorAll('label')]
      .find(each => each.textContent === 'Spawned agents can fetch web pages')!

    await act(async () => label.click())
    await act(async () => save().click())

    expect(onSave).toHaveBeenCalledWith(
      { displayName: 'Investigator', modelId: null, env: {}, webAccess: false }, 'INVESTIGATOR')
  })
})

describe('GatekeeperModal AI model request', () => {
  // The two kinds' bindings have different APIs: the gadget's code calls only the kind asked for.
  // A request naming no kind asks for a language model, as the kernel reads it.
  it.each([
    { kind: 'language', offered: ['Chat model'], starts: 'Chat model' },
    { kind: 'decision', offered: ['Decision model'], starts: 'Decision model' },
    { kind: undefined, offered: ['Chat model'], starts: 'Chat model' },
  ])('offers $offered for a request of kind $kind, starting on the first', async ({ kind, offered, starts }) => {
    await renderModal({ initialVendorId: 'ai-model', initialResourceTypeId: kind })
    const picker = () => document.body.querySelector<HTMLButtonElement>('[aria-label="Select an AI model"]')

    await vi.waitFor(() => expect(picker()?.textContent).toContain(starts))
    await act(async () => picker()!.click())

    expect(Array.from(document.body.querySelectorAll('[role="option"]'), option => option.textContent))
      .toEqual(offered)
  })
  // The chat's accept flow keeps the modal mounted, holding the last open's models meanwhile.
  it('offers no model on reopening until it has read the models again', async () => {
    testState.authenticatedApi = authenticatedApi()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const render = (open: boolean) => act(async () => root!.render(<GatekeeperModal
      open={open}
      onClose={() => {}}
      getOverseer={() => { throw new Error('not called') }}
      onCreated={() => Promise.resolve()}
      initialVendorId={open ? 'ai-model' : undefined}
      initialResourceTypeId={open ? 'language' : undefined}
    />))
    const picker = () => document.body.querySelector('[aria-label="Select an AI model"]')

    await render(true)
    await vi.waitFor(() => expect(picker()?.textContent).toContain('Chat model'))
    await render(false)
    let read!: () => void
    testState.modelsRead = new Promise(resolve => { read = resolve })
    await render(true)

    await vi.waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()?.textContent).toBe('Select an AI model')
    await act(async () => read())
    await vi.waitFor(() => expect(picker()?.textContent).toContain('Chat model'))
  })

  // As in a shared workspace, where whoever accepts may have only the other kind.
  it.each(['language', 'decision'] as const)('says so where the user has no %s models', async kind => {
    if (kind === 'decision') testState.decisionModels = []
    else testState.chatModels = []
    await renderModal({ initialVendorId: 'ai-model', initialResourceTypeId: kind })

    await vi.waitFor(() => expect(document.body.textContent).toContain(`You have no ${kind} models.`))
    expect(document.body.querySelector('[aria-label="Select an AI model"]')).toBeNull()
  })
})

describe('GatekeeperModal model pickers', () => {
  // A decision model can back an AI Model binding but can't run an agent. The AI Model picker labels
  // each model with its kind.
  it.each([
    { groupKey: 'platform:ai-model', picker: 'Select an AI model',
      options: ['Language models: Chat model', 'Decision models: Decision model'] },
    { groupKey: 'platform:agent-spawner', picker: 'Agent model', options: ['None (no agent)', 'Chat model'] },
  ])('offers $options in the $groupKey picker', async ({ groupKey, picker, options }) => {
    await renderModal()

    const group = document.body.querySelector<HTMLButtonElement>(
      `[aria-controls="connection-group-panel-${groupKey}"]`)!
    await act(async () => group.click())
    await act(async () => document.getElementById(`connection-group-panel-${groupKey}`)!
      .querySelector('button')!.click())
    await act(async () => document.body.querySelector<HTMLButtonElement>(`[aria-label="${picker}"]`)!.click())

    expect(Array.from(document.body.querySelectorAll('[role="option"]'), option => {
      const heading = option.closest('[role="group"]')?.getAttribute('aria-labelledby')
      return heading ? `${document.getElementById(heading)!.textContent}: ${option.textContent}` : option.textContent
    })).toEqual(options)
  })
})

function stubResizeObserver() {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
}

async function renderConfigurator(props: { initialAccountId?: number } = {},
  apiOptions: Parameters<typeof authenticatedApi>[0] = {}) {
  stubResizeObserver()
  await renderModal({
    initialVendorId: 'catalog', initialResourceUrlPattern: apiOptions.resource?.urlPattern ?? RESOURCE.urlPattern, ...props,
  }, apiOptions)
  await vi.waitFor(() => expect(testState.ensureResources).not.toBeNull())
  return testState.ensureResources!
}

const FLOW: ConnectFlowStart = { url: 'https://catalog.example.com/consent', nonce: 'n'.repeat(64) }

describe('GatekeeperModal configurator access requests', () => {
  it('resolves true without a pop-up when the account already holds the grants', async () => {
    api.ensureAccountResources.mockResolvedValue(null)
    const ensureResources = await renderConfigurator()

    await expect(ensureResources([IMPORT_GRANT])).resolves.toBe(true)

    expect(api.ensureAccountResources).toHaveBeenCalledExactlyOnceWith(1, [IMPORT_GRANT])
    expect(openConnectWindow).not.toHaveBeenCalled()
    expect(testState.toasts).toEqual([])
  })

  it.each([
    { outcome: 'opened' as const, toast: 'Grant the additional access in the pop-up window.' },
    { outcome: 'connected' as const, toast: 'Access granted.' },
  ])('resolves false when the consent pop-up resolves $outcome', async ({ outcome, toast }) => {
    api.ensureAccountResources.mockResolvedValue(FLOW)
    openConnectWindow.mockResolvedValue(outcome)
    const ensureResources = await renderConfigurator()

    await expect(ensureResources([IMPORT_GRANT])).resolves.toBe(false)

    expect(openConnectWindow).toHaveBeenCalledExactlyOnceWith(FLOW, testState.authenticatedApi)
    expect(testState.toasts).toEqual([{ title: toast, variant: 'success' }])
  })

  it('rejects to the configurator when the user cancels the pop-up, without a toast', async () => {
    api.ensureAccountResources.mockResolvedValue(FLOW)
    openConnectWindow.mockRejectedValue(new AuthPopupCancelledError())
    const ensureResources = await renderConfigurator()

    await expect(ensureResources([IMPORT_GRANT])).rejects.toBeInstanceOf(AuthPopupCancelledError)
    expect(testState.toasts).toEqual([])
  })

  it('rejects to the configurator when the request fails', async () => {
    api.ensureAccountResources.mockRejectedValue(new Error('Unknown resource pattern.'))
    const ensureResources = await renderConfigurator()

    await expect(ensureResources([IMPORT_GRANT])).rejects.toThrow('Unknown resource pattern.')
    expect(openConnectWindow).not.toHaveBeenCalled()
  })

  it('asks for the account the configurator was started on', async () => {
    api.ensureAccountResources.mockResolvedValue(null)
    const ensureResources = await renderConfigurator({ initialAccountId: 2 }, { accountIds: [1, 2] })

    expect(api.startResourceConfigurator).toHaveBeenCalledExactlyOnceWith(2, RESOURCE.urlPattern)
    await ensureResources([IMPORT_GRANT])
    expect(api.ensureAccountResources).toHaveBeenCalledExactlyOnceWith(2, [IMPORT_GRANT])
  })

  it('keeps the configurator running when a grant arrives for its account', async () => {
    await renderConfigurator()
    expect(testState.frameKeys).toHaveLength(1)

    await act(async () => api.subscriber!.add(
      1, accountDescription(1, [IMPORT_GRANT]), VENDOR, [RESOURCE], true, 'catalog'))

    expect(api.startResourceConfigurator).toHaveBeenCalledTimes(1)
    expect(testState.frameKeys).toHaveLength(1)
    expect(document.body.querySelector('[data-testid="resource-configurator"]')).not.toBeNull()
  })
})

describe('GatekeeperModal initial account', () => {
  it.each([RESOURCE.urlPattern, 'https://*'])(
    'skips creation-only accounts, including a preselected account, for %s', async urlPattern => {
      const resource = { ...RESOURCE, urlPattern }
      await renderConfigurator({ initialAccountId: 1 }, {
        resource, accountIds: [1, 2],
        accountResources: { 1: [{ ...resource, connectable: false, creatable: true }] },
      })

      expect(document.body.textContent).not.toContain('Catalog account 1')
      expect(api.startResourceConfigurator).toHaveBeenCalledExactlyOnceWith(2, urlPattern)
    },
  )

  it('selects the first valid account when none is given', async () => {
    await renderConfigurator({}, { accountIds: [1, 2] })

    expect(api.startResourceConfigurator).toHaveBeenCalledExactlyOnceWith(1, RESOURCE.urlPattern)
  })

  it('ignores an account the connection has no match for', async () => {
    await renderConfigurator({ initialAccountId: 7 }, { accountIds: [1, 2] })

    expect(api.startResourceConfigurator).toHaveBeenCalledExactlyOnceWith(1, RESOURCE.urlPattern)
  })

  it('does not apply to a connection the user picks themselves', async () => {
    const OTHER = { urlPattern: 'https://catalog.example.com/items/*', title: 'Catalog items', description: 'Items' }
    stubResizeObserver()
    // No connection matches the pre-seeded pattern, so the user picks one from the list.
    await renderModal(
      { initialVendorId: 'catalog', initialResourceUrlPattern: 'https://elsewhere.example.com/*', initialAccountId: 2 },
      { otherResources: [OTHER], accountIds: [1, 2] },
    )
    await act(async () => document.body.querySelector<HTMLButtonElement>(
      '[aria-controls="connection-group-panel-vendor:catalog"]')!.click())
    const item = Array.from(document.getElementById('connection-group-panel-vendor:catalog')!
      .querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.includes(OTHER.title))!
    await act(async () => item.click())

    await vi.waitFor(() => expect(testState.ensureResources).not.toBeNull())
    expect(api.startResourceConfigurator).toHaveBeenLastCalledWith(1, OTHER.urlPattern)
    expect(api.startResourceConfigurator.mock.calls.map(([accountId]) => accountId)).not.toContain(2)
  })
})

describe('GatekeeperModal resource grant step', () => {
  const GRANTABLE = { ...RESOURCE, grantable: true }

  async function clickGrantAccess() {
    stubResizeObserver()
    await renderModal(
      { initialVendorId: 'catalog', initialResourceUrlPattern: GRANTABLE.urlPattern },
      { resource: GRANTABLE, granted: [] },
    )
    const grant = await vi.waitFor(() => {
      const button = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find(candidate => candidate.textContent === 'Grant access')
      expect(button).toBeDefined()
      return button!
    })
    await act(async () => grant.click())
  }

  it('opens the consent pop-up for the missing grant', async () => {
    api.ensureAccountResources.mockResolvedValue(FLOW)
    openConnectWindow.mockResolvedValue('opened')
    await clickGrantAccess()

    expect(api.ensureAccountResources).toHaveBeenCalledExactlyOnceWith(1, [GRANTABLE.urlPattern])
    expect(openConnectWindow).toHaveBeenCalledExactlyOnceWith(FLOW, testState.authenticatedApi)
    expect(testState.toasts).toEqual([
      { title: 'Grant the additional access in the pop-up window.', variant: 'success' },
    ])
    expect(api.startResourceConfigurator).not.toHaveBeenCalled()
  })

  it('stays quiet when the user cancels the pop-up', async () => {
    api.ensureAccountResources.mockResolvedValue(FLOW)
    openConnectWindow.mockRejectedValue(new AuthPopupCancelledError())
    await clickGrantAccess()

    expect(testState.toasts).toEqual([])
  })

  it('shows the error when the request fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      api.ensureAccountResources.mockRejectedValue(new Error('Account is gone.'))
      await clickGrantAccess()

      expect(openConnectWindow).not.toHaveBeenCalled()
      expect(testState.toasts).toEqual([{ title: 'Account is gone.', variant: 'error' }])
    } finally {
      consoleError.mockRestore()
    }
  })
})


describe('stable resource type selection', () => {
  it('opens the same type by ID after its pattern changes', async () => {
    stubResizeObserver()
    await renderModal({
      initialVendorId: 'catalog', initialResourceTypeId: 'catalog',
      initialResourceUrlPattern: RESOURCE.urlPattern,
    }, { resource: { ...RESOURCE, id: 'catalog', urlPattern: 'https://new.example.com/items/:id' } })
    expect(api.startResourceConfigurator).toHaveBeenCalledWith(1, 'catalog')
  })

  it('does not redirect an unknown stored ID or unmatched old pattern to the sole current type', async () => {
    await renderModal({
      initialVendorId: 'catalog', initialResourceTypeId: 'retired',
      initialResourceUrlPattern: RESOURCE.urlPattern,
    })
    expect(api.startResourceConfigurator).not.toHaveBeenCalled()
    act(() => root!.unmount())
    root = undefined
    container?.remove()
    await renderModal({
      initialVendorId: 'catalog', initialResourceUrlPattern: 'https://old.example.com/*',
    })
    expect(api.startResourceConfigurator).not.toHaveBeenCalled()
  })

  it('recognizes an ID grant and never revives a legacy grant when the ID list is empty', async () => {
    stubResizeObserver()
    const resource = { ...RESOURCE, id: 'catalog', grantable: true }
    await renderModal({ initialVendorId: 'catalog', initialResourceTypeId: 'catalog' }, {
      resource, granted: [],
    })
    expect(api.startResourceConfigurator).not.toHaveBeenCalled()
    await act(async () => api.subscriber!.add(1, {
      ...accountDescription(1, []), grantedResourceTypeIds: ['catalog'],
    }, VENDOR, [resource], true, 'catalog'))
    expect(api.startResourceConfigurator).toHaveBeenCalledWith(1, 'catalog')
  })
})

describe('GatekeeperModal edit mode', () => {
  it('prefills the configurator and binding name, preselects the saved account, shows the hook notice, locks the type, and calls editMode.onSave', async () => {
    stubResizeObserver()
    testState.ready = true
    testState.collectedUrl = 'https://catalog.example.com/items/2'
    const onSave = vi.fn<(accountId: number, resourceUrl: string, bindingName: string) => Promise<void>>(async () => {})
    const onClose = vi.fn<() => void>()
    const resource = { ...RESOURCE, id: 'catalog' }
    await renderModal({
      onClose,
      editMode: {
        kind: 'gatekeeper',
        bindingName: 'CATALOG',
        existingBindingNames: ['OTHER'],
        vendorId: 'catalog',
        resourceTypeId: 'catalog',
        resourceUrlPattern: RESOURCE.urlPattern,
        resourceUrl: 'https://catalog.example.com/items/1',
        accountId: 2,
        notice: 'This connection has 1 hook on this gadget.',
        onSave,
      },
    }, { resource })
    await act(async () => api.subscriber!.add(2, accountDescription(2), VENDOR, [resource], true, 'catalog'))

    const findSaveButton = () => Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement | undefined
    await vi.waitFor(() => expect(findSaveButton()?.disabled).toBe(false))
    expect(api.startResourceConfigurator).toHaveBeenLastCalledWith(2, 'catalog')
    expect(testState.configurator?.initialResourceUrl).toBe('https://catalog.example.com/items/1')
    expect(document.body.textContent).toContain('This connection has 1 hook on this gadget.')
    expect(document.body.textContent).not.toContain('All connection types')

    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name used in code"]')!
    expect(nameInput.value).toBe('CATALOG')
    // Duplicate name disables save and shows an alert.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'OTHER')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(findSaveButton()?.disabled).toBe(true)
    expect(document.body.textContent).toContain('already a binding named "OTHER"')

    // Valid new name enables save and is forwarded to onSave.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'MY_CATALOG')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(findSaveButton()?.disabled).toBe(false)
    await act(async () => { findSaveButton()!.click() })

    expect(onSave).toHaveBeenCalledWith(2, 'https://catalog.example.com/items/2', 'MY_CATALOG')
    expect(onClose).toHaveBeenCalled()
  })

  it('locks grouped configurators to the binding’s own resource type in edit mode', async () => {
    stubResizeObserver()
    const catalog = { ...RESOURCE, id: 'catalog' }
    const service = {
      id: 'service',
      urlPattern: 'https://catalog.example.com/services/:id',
      title: 'Service',
      description: 'One service',
      grantable: true,
      groupedWith: 'catalog',
    }
    await renderModal({
      editMode: {
        kind: 'gatekeeper',
        bindingName: 'SERVICE',
        vendorId: 'catalog',
        resourceTypeId: 'service',
        resourceUrlPattern: service.urlPattern,
        resourceUrl: 'https://catalog.example.com/services/s1',
        accountId: 1,
        onSave: vi.fn<(accountId: number, resourceUrl: string, bindingName: string) => Promise<void>>(async () => {}),
      },
    }, {
      resource: catalog,
      otherResources: [service],
      granted: [catalog.urlPattern, service.urlPattern],
    })

    await vi.waitFor(() => expect(testState.configurator).not.toBeNull())
    expect(testState.configurator?.acceptedResourceUrlPatterns).toEqual([service.urlPattern])
  })

  it('shows an unavailable message when the bound resource type is disabled in the catalog', async () => {
    await renderModal({
      editMode: {
        kind: 'gatekeeper',
        bindingName: 'DISABLED',
        vendorId: 'catalog',
        resourceTypeId: 'disabled-type',
        resourceUrlPattern: 'https://catalog.example.com/disabled/:id',
        resourceUrl: 'https://catalog.example.com/disabled/1',
        onSave: vi.fn<(accountId: number, resourceUrl: string, bindingName: string) => Promise<void>>(async () => {}),
      },
    }, { resource: { ...RESOURCE, id: 'catalog' } })

    expect(document.body.textContent).toContain('This connection type is no longer available.')
    expect(document.body.textContent).not.toContain('Loading connection configuration...')
  })

  it('supports bindingName-only edit mode for non-configurable bindings', async () => {
    const onSave = vi.fn<(bindingName: string) => Promise<void>>(async () => {})
    const onClose = vi.fn<() => void>()
    await renderModal({
      onClose,
      editMode: {
        kind: 'bindingName',
        title: 'Context Library',
        bindingName: 'CONTEXT',
        existingBindingNames: ['REPO'],
        onSave,
      },
    })

    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name used in code"]')!
    expect(nameInput.value).toBe('CONTEXT')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'DOCS_CONTEXT')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveButton = Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement
    await act(async () => { saveButton.click() })

    expect(onSave).toHaveBeenCalledWith('DOCS_CONTEXT')
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps legacy or collaborator service bindings unselected and runs rename-only on name edits', async () => {
    stubResizeObserver()
    testState.ready = true
    testState.collectedUrl = 'https://catalog.example.com/items/1'
    const onSave = vi.fn<(accountId: number, resourceUrl: string, bindingName: string) => Promise<void>>(async () => {})
    const onRename = vi.fn<(bindingName: string) => Promise<void>>(async () => {})
    const onClose = vi.fn<() => void>()
    const resource = { ...RESOURCE, id: 'catalog' }
    await renderModal({
      onClose,
      editMode: {
        kind: 'gatekeeper',
        bindingName: 'CATALOG',
        existingBindingNames: ['OTHER'],
        vendorId: 'catalog',
        resourceTypeId: 'catalog',
        resourceUrlPattern: RESOURCE.urlPattern,
        resourceUrl: 'https://catalog.example.com/items/1',
        // No accountId: legacy binding or created by another workspace member.
        onSave,
        onRename,
      },
    }, { resource })

    // Viewer has a valid account (id=1), but edit mode must NOT auto-select it.
    expect(api.startResourceConfigurator).not.toHaveBeenCalled()
    const findSaveButton = () => Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement | undefined
    expect(findSaveButton()?.disabled).toBe(true)

    // Editing only the binding name enables Save and uses onRename (never replacing the target).
    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name used in code"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'TEAM_CATALOG')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(findSaveButton()?.disabled).toBe(false)
    await act(async () => { findSaveButton()!.click() })

    expect(onRename).toHaveBeenCalledWith('TEAM_CATALOG')
    expect(onSave).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('lets a viewer explicitly select their account to replace a legacy/collaborator service binding', async () => {
    stubResizeObserver()
    testState.ready = true
    testState.collectedUrl = 'https://catalog.example.com/items/1'
    const onSave = vi.fn<(accountId: number, resourceUrl: string, bindingName: string) => Promise<void>>(async () => {})
    const onRename = vi.fn<(bindingName: string) => Promise<void>>(async () => {})
    const resource = { ...RESOURCE, id: 'catalog' }
    await renderModal({
      editMode: {
        kind: 'gatekeeper',
        bindingName: 'CATALOG',
        vendorId: 'catalog',
        resourceTypeId: 'catalog',
        resourceUrlPattern: RESOURCE.urlPattern,
        resourceUrl: 'https://catalog.example.com/items/1',
        onSave,
        onRename,
      },
    }, { resource })

    expect(api.startResourceConfigurator).not.toHaveBeenCalled()
    const accountButton = Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Catalog account 1')) as HTMLButtonElement
    await act(async () => { accountButton.click() })

    await vi.waitFor(() => expect(api.startResourceConfigurator).toHaveBeenLastCalledWith(1, 'catalog'))
    const saveButton = Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement
    await vi.waitFor(() => expect(saveButton.disabled).toBe(false))
    await act(async () => { saveButton.click() })

    expect(onSave).toHaveBeenCalledWith(1, 'https://catalog.example.com/items/1', 'CATALOG')
    expect(onRename).not.toHaveBeenCalled()
  })

  it('allows renaming a service binding when the viewer has no connected accounts for that vendor', async () => {
    stubResizeObserver()
    const onSave = vi.fn<(accountId: number, resourceUrl: string, bindingName: string) => Promise<void>>(async () => {})
    const onRename = vi.fn<(bindingName: string) => Promise<void>>(async () => {})
    const onClose = vi.fn<() => void>()
    const resource = { ...RESOURCE, id: 'catalog' }
    await renderModal({
      onClose,
      editMode: {
        kind: 'gatekeeper',
        bindingName: 'CATALOG',
        vendorId: 'catalog',
        resourceTypeId: 'catalog',
        resourceUrlPattern: RESOURCE.urlPattern,
        resourceUrl: 'https://catalog.example.com/items/1',
        onSave,
        onRename,
      },
    }, { resource, accountIds: [] })

    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name used in code"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'RENAMED_CATALOG')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveButton = Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement
    expect(saveButton.disabled).toBe(false)
    await act(async () => { saveButton.click() })

    expect(onRename).toHaveBeenCalledWith('RENAMED_CATALOG')
    expect(onSave).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps an unavailable AI model selected in edit mode so a name-only edit does not swap models', async () => {
    const onSave = vi.fn<(modelId: string, bindingName: string) => Promise<void>>(async () => {})
    const onClose = vi.fn<() => void>()
    testState.chatModels = [{ type: 'agent', id: 'viewer-model', name: 'Viewer Model' }]
    await renderModal({
      onClose,
      editMode: {
        kind: 'aiModel',
        bindingName: 'LLM',
        modelId: 'collaborator-private-model',
        modelName: 'Private Claude',
        modelKind: 'language',
        onSave,
      },
    })

    expect(document.body.textContent).toContain('Private Claude (current)')
    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name used in code"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'CHAT_LLM')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveButton = Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement
    await act(async () => { saveButton.click() })

    expect(onSave).toHaveBeenCalledWith('collaborator-private-model', 'CHAT_LLM')
    expect(onClose).toHaveBeenCalled()
  })

  it('prevents dismissing the modal via Close or Escape while an edit save is in flight', async () => {
    let finishSave!: () => void
    const onSave = vi.fn<(bindingName: string) => Promise<void>>(
      () => new Promise<void>((resolve) => { finishSave = resolve }),
    )
    const onClose = vi.fn<() => void>()
    await renderModal({
      onClose,
      editMode: {
        kind: 'bindingName',
        title: 'Context Library',
        bindingName: 'CONTEXT',
        onSave,
      },
    })

    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name used in code"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'CTX')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveButton = Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement
    await act(async () => { saveButton.click() })

    const closeButton = document.body.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!
    expect(closeButton.disabled).toBe(true)
    await act(async () => {
      closeButton.click()
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => { finishSave() })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('disables Save when an open resource configurator is not ready even if the binding name changed', async () => {
    stubResizeObserver()
    testState.ready = false
    const onSave = vi.fn<(accountId: number, resourceUrl: string, bindingName: string) => Promise<void>>(async () => {})
    const onRename = vi.fn<(bindingName: string) => Promise<void>>(async () => {})
    const resource = { ...RESOURCE, id: 'catalog' }
    await renderModal({
      editMode: {
        kind: 'gatekeeper',
        bindingName: 'CATALOG',
        vendorId: 'catalog',
        resourceTypeId: 'catalog',
        resourceUrlPattern: RESOURCE.urlPattern,
        resourceUrl: 'https://catalog.example.com/items/1',
        accountId: 1,
        onSave,
        onRename,
      },
    }, { resource })

    await vi.waitFor(() => expect(document.body.querySelector('[data-testid="resource-configurator"]')).not.toBeNull())
    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name used in code"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'RENAMED_CATALOG')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveButton = Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)
    await act(async () => { saveButton.click() })
    expect(onRename).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('saves on Enter in the binding name input for non-rename-only edit modes', async () => {
    const onSave = vi.fn<(modelId: string, bindingName: string) => Promise<void>>(async () => {})
    const onClose = vi.fn<() => void>()
    testState.chatModels = [{ type: 'agent', id: 'm1', name: 'Model One' }]
    await renderModal({
      onClose,
      editMode: {
        kind: 'aiModel',
        bindingName: 'LLM',
        modelId: 'm1',
        modelName: 'Model One',
        modelKind: 'language',
        onSave,
      },
    })

    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name used in code"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'PRIMARY_LLM')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })

    expect(onSave).toHaveBeenCalledWith('m1', 'PRIMARY_LLM')
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
