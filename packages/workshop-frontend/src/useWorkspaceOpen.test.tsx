// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import {
  ACCESS_CONFIRMATION_ERROR_CODES,
  AUTH_ERROR_CODES,
  createAuthError,
  createOpenWorkspaceError,
  OPEN_WORKSPACE_ERROR_CODES,
  type AuthenticatedApi,
  type WorkspaceMetadata,
  type ObserverAccountChoice,
  type ObserverBindingNeed,
  type ObserverConfigCallback,
  type Overseer,
} from '@gadgets/workshop-shared/api'
import WorkspaceOpenErrorPage from './components/WorkspaceOpenErrorPage'
import { reportIssue } from './errorReporting'
import { useWorkspaceOpen, type WorkspaceOpenTarget } from './useWorkspaceOpen'
import { workspaceIdOf } from './workspaceUrlIds'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('./errorReporting', async importOriginal => ({
  ...await importOriginal<typeof import('./errorReporting')>(),
  reportIssue: vi.fn<typeof reportIssue>(),
}))

vi.mock('./components/WorkshopControls', () => ({
  WorkshopButton: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(next => { resolve = next })
  return { promise, resolve }
}

function disposableStub<T extends object>(value: T, dispose = vi.fn<() => void>()) {
  return Object.assign(value, { [Symbol.dispose]: dispose }) as T & Disposable
}

function api(overseer: RpcStub<Overseer>): RpcStub<AuthenticatedApi> {
  return { openWorkspace: () => overseer } as unknown as RpcStub<AuthenticatedApi>
}

const openOverseer = () => disposableStub({
  subscribeToMetadata: vi.fn<
    (callback: (metadata: WorkspaceMetadata) => void) => Promise<RpcStub<{}>>
  >(async callback => {
      callback(METADATA)
      return disposableStub({}) as RpcStub<{}>
    }),
}) as unknown as RpcStub<Overseer>

const failingOverseer = (error: Error, dispose = vi.fn<() => void>()) => disposableStub({
  subscribeToMetadata: vi.fn<() => Promise<RpcStub<{}>>>(async () => { throw error }),
}, dispose) as unknown as RpcStub<Overseer>

// A session of workspace `id`, which says `urlId` if given, as one that builds in it does.
const sessionOf = (id: string, urlId?: string) => disposableStub({
  subscribeToMetadata: async (callback: (metadata: WorkspaceMetadata) => void) => {
    callback({ id, urlId, title: 'Quarterly planning' })
    return disposableStub({}) as RpcStub<{}>
  },
}) as unknown as RpcStub<Overseer>

const METADATA = {
  id: 'workspace-1',
  title: 'Quarterly planning',
  provisional: false,
} as WorkspaceMetadata

const need = (gatekeeperId: number): ObserverBindingNeed =>
  ({ gatekeeperId, vendorId: 'google', resourceTitle: `Doc ${gatekeeperId}` })

function WorkspaceProbe({ authenticatedApi }: { authenticatedApi: RpcStub<AuthenticatedApi> }) {
  const state = useWorkspaceOpen({
    target: { workspace: 'workspace-1' },
    authenticatedApi,
    onMetadata: () => {},
    onShareKeyConsumed: () => {},
  })
  if (state.error?.kind === 'open') {
    return (
      <WorkspaceOpenErrorPage
        kind={state.error.failure}
        onGoToWorkspaces={() => {}}
        onRetry={state.retry}
      />
    )
  }
  if (state.error?.kind === 'message') return <p>{state.error.message}</p>
  return <p>{state.connectionLost ? 'Reconnecting' : state.metadata?.title}</p>
}

describe('useWorkspaceOpen', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    document.title = ''
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('disposes a metadata subscription that resolves after its load attempt is cleaned up', async () => {
    const pendingSubscription = deferred<RpcStub<{}>>()
    const overseerDispose = vi.fn<() => void>()
    const overseer = disposableStub({
      subscribeToMetadata: vi.fn<() => Promise<RpcStub<{}>>>(() => pendingSubscription.promise),
    }, overseerDispose) as unknown as RpcStub<Overseer>
    const subscriptionDispose = vi.fn<() => void>()
    const subscription = disposableStub({}, subscriptionDispose) as RpcStub<{}>
    const authenticatedApi = api(overseer)

    function Probe() {
      useWorkspaceOpen({
        target: { workspace: 'workspace-1' },
        authenticatedApi,
        onMetadata: () => {},
        onShareKeyConsumed: () => {},
      })
      return null
    }

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(<Probe />))

    act(() => root!.unmount())
    root = undefined
    await act(async () => { pendingSubscription.resolve(subscription); await Promise.resolve() })

    expect(overseerDispose).toHaveBeenCalledOnce()
    expect(subscriptionDispose).toHaveBeenCalledOnce()
  })

  it('clears loaded metadata and title and disposes the failed stub after access is denied', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    document.title = 'outside'
    const firstSubscriptionDispose = vi.fn<() => void>()
    const firstOverseer = disposableStub({
      subscribeToMetadata: vi.fn<
        (callback: (metadata: WorkspaceMetadata) => void) => Promise<RpcStub<{}>>
      >(async callback => {
          callback(METADATA)
          return disposableStub({}, firstSubscriptionDispose) as RpcStub<{}>
        }),
    }) as unknown as RpcStub<Overseer>
    const deniedOverseerDispose = vi.fn<() => void>()
    const deniedOverseer = disposableStub({
      subscribeToMetadata: vi.fn<() => Promise<RpcStub<{}>>>(async () => {
        throw createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied)
      }),
    }, deniedOverseerDispose) as unknown as RpcStub<Overseer>

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(<WorkspaceProbe authenticatedApi={api(firstOverseer)} />))
    expect(container.textContent).toContain('Quarterly planning')
    expect(document.title).toBe('Quarterly planning - Cloudflare OS')

    await act(async () => root!.render(<WorkspaceProbe authenticatedApi={api(deniedOverseer)} />))
    expect(container.textContent).toContain("You don't have access to this workspace")
    expect(container.textContent).not.toContain('Quarterly planning')
    expect(document.title).toBe('Cloudflare OS')
    expect(firstSubscriptionDispose).toHaveBeenCalledOnce()
    expect(deniedOverseerDispose).toHaveBeenCalledOnce()
  })

  it('shows the share-links-disabled page when a new redeemer is refused', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const overseer = disposableStub({
      subscribeToMetadata: vi.fn<() => Promise<RpcStub<{}>>>(async () => {
        throw createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled)
      }),
    }) as unknown as RpcStub<Overseer>

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(<WorkspaceProbe authenticatedApi={api(overseer)} />))

    expect(container.textContent).toContain('Share links are turned off for this workspace')
    expect(container.textContent)
      .toContain('Ask the workspace owner to add you directly, then try again.')
  })

  it('redeems an old share-link fragment when opening the workspace', async () => {
    window.history.replaceState(null, '', '#share=abc123')
    const openWorkspace = vi.fn<(...args: unknown[]) => RpcStub<Overseer>>(() => openOverseer())
    const authenticatedApi = { openWorkspace } as unknown as RpcStub<AuthenticatedApi>

    try {
      container = document.createElement('div')
      document.body.append(container)
      root = createRoot(container)
      await act(async () => root!.render(<WorkspaceProbe authenticatedApi={authenticatedApi} />))
    } finally {
      window.history.replaceState(null, '', window.location.pathname)
    }

    expect(container.textContent).toBe('Quarterly planning')
    expect(openWorkspace).toHaveBeenCalledOnce()
    expect(openWorkspace.mock.calls[0]).toEqual(['workspace-1', 'abc123', expect.anything()])
  })

  it('retries a reopen that fails on a live connection until it succeeds', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const failedDispose = vi.fn<() => void>()
    const failed = failingOverseer(
      new Error('Durable Object reset because its code was updated.'), failedDispose)
    const openWorkspace = vi.fn<() => RpcStub<Overseer>>()
      .mockReturnValueOnce(failed)
      .mockReturnValueOnce(failed)
      .mockReturnValue(openOverseer())
    const reconnected = { openWorkspace } as unknown as RpcStub<AuthenticatedApi>

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(<WorkspaceProbe authenticatedApi={api(openOverseer())} />))
    expect(container.textContent).toBe('Quarterly planning')

    vi.useFakeTimers()
    await act(async () => root!.render(<WorkspaceProbe authenticatedApi={reconnected} />))
    expect(container.textContent).toBe('Reconnecting')
    expect(openWorkspace).toHaveBeenCalledOnce()

    // Each wait is the longest its jittered backoff can be.
    await act(async () => vi.advanceTimersByTimeAsync(1_150))
    expect(container.textContent).toBe('Reconnecting')
    expect(openWorkspace).toHaveBeenCalledTimes(2)

    await act(async () => vi.advanceTimersByTimeAsync(2_300))
    expect(container.textContent).toBe('Quarterly planning')
    expect(failedDispose).toHaveBeenCalledTimes(2)

    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    expect(openWorkspace).toHaveBeenCalledTimes(3)
    expect(reportIssue).not.toHaveBeenCalled()
  })

  // Reopens a workspace on a connection where every open fails with `error`, through the
  // longest jittered waits before the second, third and fourth attempts.
  async function failReopens(error: Error) {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(<WorkspaceProbe authenticatedApi={api(openOverseer())} />))

    vi.useFakeTimers()
    const failing = api(failingOverseer(error))
    await act(async () => root!.render(<WorkspaceProbe authenticatedApi={failing} />))
    for (const wait of [1_150, 2_300, 4_600]) {
      await act(async () => vi.advanceTimersByTimeAsync(wait))
    }
    expect(container!.textContent).toBe('Reconnecting')
  }

  it('reports a reopen once, when two retries have not cured it', async () => {
    await failReopens(new Error('Durable Object reset because its code was updated.'))
    expect(reportIssue).toHaveBeenCalledExactlyOnceWith(
      'gadget.reopen', expect.any(Error), { severity: 'warning', gadgetId: 'workspace-1' })
  })

  it.each([
    ['a dropped socket', new Error('Peer closed WebSocket')],
    ['an expired session', createAuthError(AUTH_ERROR_CODES.invalidSessionToken)],
  ])('does not report a reopen that fails with %s', async (_, error) => {
    await failReopens(error)
    expect(reportIssue).not.toHaveBeenCalled()
  })

  describe('account prompts for opening gadgets', () => {
    let observerConfig: { needs: ObserverBindingNeed[]; resolve: (choices: ObserverAccountChoice[]) => void } | null
    let createObserverConfigCallback: (signal: AbortSignal, subject: 'gadget') => RpcStub<ObserverConfigCallback>

    async function renderHook() {
      const overseer = disposableStub({
        subscribeToMetadata: vi.fn<() => Promise<RpcStub<{}>>>(async () => disposableStub({}) as RpcStub<{}>),
      }) as unknown as RpcStub<Overseer>
      const authenticatedApi = api(overseer)
      function Probe() {
        const workspace = useWorkspaceOpen({
          target: { workspace: 'workspace-1' },
          authenticatedApi,
          onMetadata: () => {},
          onShareKeyConsumed: () => {},
        })
        observerConfig = workspace.observerConfig
        createObserverConfigCallback = workspace.createObserverConfigCallback
        return null
      }
      container = document.createElement('div')
      document.body.append(container)
      root = createRoot(container)
      await act(async () => root!.render(<Probe />))
    }

    // Wrapped, since an async function returning the pending answer would wait for it.
    async function prompt(signal: AbortSignal, needs: ObserverBindingNeed[]) {
      const callback = createObserverConfigCallback(signal, 'gadget')
      let answer!: Promise<unknown>
      await act(async () => { answer = Promise.resolve(callback.configure(needs)) })
      answer.catch(() => {})
      return { answer }
    }

    it('answers a gadget prompt with the accounts the user chose', async () => {
      await renderHook()
      const { answer } = await prompt(new AbortController().signal, [need(1)])
      expect(observerConfig?.needs).toEqual([need(1)])

      await act(async () => observerConfig!.resolve([{ gatekeeperId: 1, accountId: 4 }]))

      await expect(answer).resolves.toEqual([{ gatekeeperId: 1, accountId: 4 }])
      expect(observerConfig).toBeNull()
    })

    it('lets a newer gadget prompt supersede an unanswered one, and fails a prompt whose gadget is left', async () => {
      await renderHook()
      const left = new AbortController()
      const first = await prompt(new AbortController().signal, [need(1)])
      const second = await prompt(left.signal, [need(2)])

      await expect(first.answer).rejects.toMatchObject({ code: ACCESS_CONFIRMATION_ERROR_CODES.notAsked })
      expect(observerConfig?.needs).toEqual([need(2)])

      await act(async () => left.abort())

      await expect(second.answer).rejects.toMatchObject({ code: ACCESS_CONFIRMATION_ERROR_CODES.notAsked })
      expect(observerConfig).toBeNull()
    })
  })

  describe('url ids', () => {
    let workspaceId: string | undefined
    function Probe({ target, authenticatedApi }: {
      target: WorkspaceOpenTarget; authenticatedApi: RpcStub<AuthenticatedApi>
    }) {
      const state = useWorkspaceOpen({
        target, authenticatedApi,
        onMetadata: () => {},
        // As the editor does: the key leaves the address once it is used up.
        onShareKeyConsumed: () => window.history.replaceState(null, '', window.location.pathname),
      })
      workspaceId = state.workspaceId
      return state.error?.kind === 'open'
        ? <WorkspaceOpenErrorPage kind={state.error.failure} onGoToWorkspaces={() => {}} onRetry={state.retry} />
        : null
    }

    // Renders into one root for the whole test, so that a second render is the same page.
    let mounted = false
    afterEach(() => { mounted = false })
    async function render(props: Parameters<typeof Probe>[0]) {
      if (!mounted) {
        container = document.createElement('div')
        document.body.append(container)
        root = createRoot(container)
        mounted = true
      }
      await act(async () => root!.render(<Probe {...props} />))
    }

    it('keeps its session when the address comes to name the workspace by the url id it said', async () => {
      const id = 'a'.repeat(64), urlId = 'a'.repeat(22)
      const openWorkspace = vi.fn<(id: string) => RpcStub<Overseer>>(() => sessionOf(id, urlId))
      const authenticatedApi = { openWorkspace } as unknown as RpcStub<AuthenticatedApi>
      await render({ target: { workspace: id }, authenticatedApi })
      expect(openWorkspace.mock.calls.map(([opened]) => opened)).toEqual([id])

      await render({ target: { workspace: urlId }, authenticatedApi })
      expect(openWorkspace).toHaveBeenCalledOnce()
      expect(workspaceId).toBe(id)

      // Another tab forgets it (trims it from the record they share), and the session it said
      // it of is still the one.
      localStorage.setItem('workshop-app:workspace-url-ids', '{}')
      window.dispatchEvent(new StorageEvent('storage', { key: 'workshop-app:workspace-url-ids', newValue: '{}' }))
      expect(workspaceIdOf(urlId)).toBeUndefined()
      await render({ target: { workspace: urlId }, authenticatedApi })
      expect(openWorkspace).toHaveBeenCalledOnce()
      expect(workspaceId).toBe(id)

      // Another workspace is another session, opened by the name the address has.
      const other = 'b'.repeat(22)
      await render({ target: { workspace: other }, authenticatedApi })
      expect(openWorkspace.mock.calls.map(([opened]) => opened)).toEqual([id, other])
    })

    it('learns which workspace a url id names from the session it opens, even one that only uses it', async () => {
      const id = 'c'.repeat(64), urlId = 'c'.repeat(22)
      expect(workspaceIdOf(urlId)).toBeUndefined()
      const openWorkspace = vi.fn<(id: string) => RpcStub<Overseer>>(() => sessionOf(id))
      await render({ target: { workspace: urlId }, authenticatedApi: { openWorkspace } as unknown as RpcStub<AuthenticatedApi> })
      expect(openWorkspace.mock.calls.map(([opened]) => opened)).toEqual([urlId])
      expect(workspaceIdOf(urlId)).toBe(id)
      expect(workspaceId).toBe(id)
    })

    it('opens a link to one gadget by its url id alone, and says its workspace without naming it by the link', async () => {
      const id = 'd'.repeat(64), gadgetUrlId = 'd'.repeat(22)
      const openGadget = vi.fn<(urlId: string, shareKey?: string) => RpcStub<Overseer>>(() => sessionOf(id))
      await render({ target: { gadget: gadgetUrlId }, authenticatedApi: { openGadget } as unknown as RpcStub<AuthenticatedApi> })
      expect(openGadget).toHaveBeenCalledExactlyOnceWith(gadgetUrlId, undefined)
      expect(workspaceId).toBe(id)
      // A gadget's url id is no name for its workspace.
      expect(workspaceIdOf(gadgetUrlId)).toBeUndefined()
    })

    it('offers to try again where a url id finds nothing, which a missing workspace id does not', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const missing = api(failingOverseer(createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound)))
      await render({ target: { workspace: 'e'.repeat(64) }, authenticatedApi: missing })
      expect(container!.textContent).toContain('Workspace not found')
      expect(container!.textContent).not.toContain('Try again')

      await render({ target: { workspace: 'e'.repeat(22) }, authenticatedApi: missing })
      expect(container!.textContent).toContain('Nothing found at this link')
      expect(container!.textContent).toContain('Try again')
    })

    it.each([
      ['a url id that found nothing', createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound), 'Nothing found at this link'],
      ['a server that could not be asked', new Error('The lookup is unavailable.'), 'We couldn’t load this workspace'],
    ])('tries %s again with the share key its address came with, and never after', async (_, failure, notice) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const id = 'f'.repeat(64), urlId = 'f'.repeat(22)
      window.history.replaceState(null, '', '#share=k3y')
      const openWorkspace = vi.fn<(id: string, shareKey?: string) => RpcStub<Overseer>>()
        .mockReturnValueOnce(failingOverseer(failure))
        .mockImplementation(() => sessionOf(id))
      await render({ target: { workspace: urlId }, authenticatedApi: { openWorkspace } as unknown as RpcStub<AuthenticatedApi> })
      // Still in the address, so that reloading the page tries it again too.
      expect(window.location.hash).toBe('#share=k3y')
      expect(container!.textContent!.replaceAll("'", '’')).toContain(notice)

      const tryAgain = [...container!.querySelectorAll('button')].find(button => button.textContent === 'Try again')!
      await act(async () => tryAgain.click())
      expect(workspaceId).toBe(id)
      expect(window.location.hash).toBe('')

      // The server has answered for the key: a later open, as after a reconnect, goes without it.
      await render({ target: { workspace: urlId }, authenticatedApi: { openWorkspace } as unknown as RpcStub<AuthenticatedApi> })
      expect(openWorkspace.mock.calls.map(([, shareKey]) => shareKey)).toEqual(['k3y', 'k3y', undefined])
    })

    it('keeps the share key in the address until the server has answered for it, for a reload to try again', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const id = '8'.repeat(64), urlId = '8'.repeat(22)
      window.history.replaceState(null, '', '#share=k3y')
      const openWorkspace = vi.fn<(id: string, shareKey?: string) => RpcStub<Overseer>>()
        .mockReturnValueOnce(failingOverseer(createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound)))
        .mockImplementation(() => sessionOf(id))
      const authenticatedApi = { openWorkspace } as unknown as RpcStub<AuthenticatedApi>
      await render({ target: { workspace: urlId }, authenticatedApi })
      expect(container!.textContent).toContain('Nothing found at this link')

      // Reloaded: a new page, which knows only its address.
      await act(async () => root!.unmount())
      mounted = false
      await render({ target: { workspace: urlId }, authenticatedApi })
      expect(workspaceId).toBe(id)
      expect(openWorkspace.mock.calls.map(([, shareKey]) => shareKey)).toEqual(['k3y', 'k3y'])
      expect(window.location.hash).toBe('')
    })

    it('drops a share key the workspace has answered for, so that trying again goes without it', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      window.history.replaceState(null, '', '#share=k3y')
      const openWorkspace = vi.fn<(id: string, shareKey?: string) => RpcStub<Overseer>>(() =>
        failingOverseer(createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied)))
      await render({ target: { workspace: '9'.repeat(22) }, authenticatedApi: { openWorkspace } as unknown as RpcStub<AuthenticatedApi> })
      const tryAgain = [...container!.querySelectorAll('button')].find(button => button.textContent === 'Try again')!
      await act(async () => tryAgain.click())
      expect(openWorkspace.mock.calls.map(([, shareKey]) => shareKey)).toEqual(['k3y', undefined])
    })
  })
})
