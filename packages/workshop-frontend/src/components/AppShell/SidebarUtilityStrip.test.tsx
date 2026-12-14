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
import { Toasty, TooltipProvider } from '@cloudflare/kumo'
import { ExpiredAccountsProvider } from '../ExpiredAccountsProvider'

const state = vi.hoisted(() => ({
  api: null as RpcStub<AuthenticatedApi> | null,
}))

vi.mock('../../AuthContext', () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: state.api }),
}))
vi.mock('../../ThemeContext', () => ({
  useTheme: () => ({ themeMode: 'system', resolvedThemeMode: 'light', setThemeMode: vi.fn<() => void>() }),
}))
vi.mock('../UserMenu', () => ({
  default: () => <div data-testid="user-menu" />,
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={to} {...props}>{children}</a>
  ),
  useNavigate: () => vi.fn<() => Promise<void>>(async () => {}),
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => unknown }) =>
    select({ location: { pathname: '/' } }),
}))

import SidebarUtilityStrip from './SidebarUtilityStrip'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let container: HTMLDivElement | undefined

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  container?.remove()
  root = undefined
  state.api = null
})

describe('SidebarUtilityStrip expired-account indicator', () => {
  it('subscribes with expiredOnly, shows the danger dot only while expired accounts exist, and disposes on unmount', async () => {
    let subscriber!: ConnectedAccountsSubscriber
    const dispose = vi.fn<() => void>()
    const subscribeConnectedAccounts = vi.fn<
      (sub: ConnectedAccountsSubscriber, filter?: ConnectedAccountsFilter) => Promise<void> & { [Symbol.dispose](): void }
    >(
      (sub: ConnectedAccountsSubscriber, _filter?: ConnectedAccountsFilter) => {
        subscriber = sub
        sub.ready()
        return Object.assign(Promise.resolve(), { [Symbol.dispose]: dispose })
      },
    )
    state.api = { subscribeConnectedAccounts } as unknown as RpcStub<AuthenticatedApi>

    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(
        <TooltipProvider>
          <Toasty>
            <ExpiredAccountsProvider authenticatedApi={state.api!}>
              <SidebarUtilityStrip />
            </ExpiredAccountsProvider>
          </Toasty>
        </TooltipProvider>,
      )
    })

    expect(subscribeConnectedAccounts).toHaveBeenCalledWith(expect.anything(), { expiredOnly: true })

    const link = () => container!.querySelector<HTMLAnchorElement>('a[href="/gatekeepers"]')!
    expect(link().getAttribute('aria-label')).toBe('Gatekeepers')
    expect(link().querySelector('.bg-kumo-danger')).toBeNull()

    await act(async () => {
      subscriber.add(1, { displayName: 'alice@work.com', avatar: { url: '' } }, { displayName: 'Google', url: 'https://google.com' }, [], false, 'google')
      subscriber.add(2, { displayName: 'Jira', avatar: { url: '' } }, { displayName: 'Jira', url: 'https://jira.example' }, [], false, 'jira')
    })
    expect(link().getAttribute('aria-label')).toBe('Gatekeepers (2 connections need reconnection)')
    expect(link().querySelector('.bg-kumo-danger')).not.toBeNull()

    await act(async () => {
      subscriber.remove(1)
      subscriber.remove(2)
    })
    expect(link().getAttribute('aria-label')).toBe('Gatekeepers')
    expect(link().querySelector('.bg-kumo-danger')).toBeNull()

    await act(async () => {
      root!.unmount()
      root = undefined
    })
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})
