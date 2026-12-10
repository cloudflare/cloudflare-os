// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { Toasty } from '@cloudflare/kumo'
import type { AuthenticatedApi, WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import { CHATS_PAUSED } from '../../features/notifications/ChatsPausedMark'

const state = vi.hoisted(() => ({
  api: null as Pick<AuthenticatedApi, 'listWorkspaces' | 'whoami'> | null,
}))
vi.mock('../../AuthContext', () => ({ useAuthenticatedApi: () => ({ authenticatedApi: state.api }) }))
vi.mock('../../ShareModal', () => ({ default: () => null }))

import { SidebarWorkspacesLists, SidebarWorkspacesProvider } from './SidebarWorkspaces'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = new Date('2026-12-01T12:00:00Z')
const own: WorkspaceMetadataWithTimestamps = { id: 'own', title: 'Budget', created: at, lastActive: at }
const shared: WorkspaceMetadataWithTimestamps = {
  id: 'shared', title: 'Launch plan', created: at, lastActive: at,
  owner: { type: 'user', id: 'grace', name: 'Grace' }, role: 'build',
}
const paused: WorkspaceMetadataWithTimestamps = {
  ...shared, chatAccessRequired: [{ gatekeeperId: 7, vendorId: 'github', reason: 'unverified' }],
}

let root: Root | undefined
let host: HTMLDivElement | undefined
const unmount = async () => {
  await act(async () => root?.unmount())
  host?.remove()
  root = host = undefined
}
afterEach(async () => { await unmount(); vi.unstubAllGlobals() })

/** Mounts the sidebar's lists as the shell does, over what the account lists right now. */
const mountSidebar = async (listed: WorkspaceMetadataWithTimestamps[], collapsed = false) => {
  await unmount()
  vi.stubGlobal('scrollTo', vi.fn<() => void>())
  state.api = {
    listWorkspaces: async () => listed,
    whoami: async () => ({ type: 'user', id: 'me', name: 'Me' }),
  }
  const base = createRootRoute({ component: () => (
    <Toasty>
      <SidebarWorkspacesProvider>
        <SidebarWorkspacesLists collapsed={collapsed} />
      </SidebarWorkspacesProvider>
    </Toasty>
  ) })
  const router = createRouter({ routeTree: base, history: createMemoryHistory({ initialEntries: ['/'] }) })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => { await router.load(); root!.render(<RouterProvider router={router} />) })
}

const row = (id: string) => host!.querySelector<HTMLAnchorElement>(`a[href="/workspace/${id}"]`)!
const pausedMark = (id: string) => row(id).querySelector(`[role="img"][aria-label="${CHATS_PAUSED}"]`)

it('marks a shared workspace whose chats are paused until the account stops listing it so', async () => {
  await mountSidebar([own, paused])
  expect(pausedMark('shared')?.getAttribute('title')).toBe(CHATS_PAUSED)
  expect(pausedMark('own')).toBeNull()

  // The workspace opens over the whole shell, so coming back from confirming there lists anew.
  await mountSidebar([own, shared])
  expect(row('shared').textContent).toContain('Launch plan')
  expect(pausedMark('shared')).toBeNull()

  await mountSidebar([{ ...shared, chatAccessRequired: [] }])
  expect(pausedMark('shared')).toBeNull()
})

it('says so in the name and tooltip of a collapsed row, which shows no title', async () => {
  await mountSidebar([own, paused], true)
  const name = (id: string) => row(id).querySelector('.sr-only')!.textContent
  expect(name('shared')).toBe(`Launch plan, ${CHATS_PAUSED.toLowerCase()}`)
  expect(row('shared').title).toBe(`Launch plan\n${CHATS_PAUSED}`)
  expect(row('shared').querySelector(`[aria-hidden="true"][title="${CHATS_PAUSED}"]`)).not.toBeNull()
  expect(name('own')).toBe('Budget')
  expect(row('own').title).toBe('Budget')
})
