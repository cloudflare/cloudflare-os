// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { Toasty } from '@cloudflare/kumo'
import type { AuthenticatedApi, WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import { CHATS_PAUSED } from '../features/notifications/ChatsPausedMark'

const state = vi.hoisted(() => ({
  api: null as Pick<AuthenticatedApi, 'listWorkspaces' | 'whoami'> | null,
}))
vi.mock('../AuthContext', () => ({ useAuthenticatedApi: () => ({ authenticatedApi: state.api }) }))
vi.mock('../ShareModal', () => ({ default: () => null }))

import GadgetList from './GadgetList'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let host: HTMLDivElement | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  vi.unstubAllGlobals()
})

it('marks a shared workspace whose chats are paused, as the account lists it', async () => {
  vi.stubGlobal('scrollTo', vi.fn<() => void>())
  const at = new Date('2026-12-01T12:00:00Z')
  const listed: WorkspaceMetadataWithTimestamps[] = [
    { id: 'own', title: 'Budget', created: at, lastActive: at },
    {
      id: 'shared', title: 'Launch plan', created: at, lastActive: at,
      owner: { type: 'user', id: 'grace', name: 'Grace' }, role: 'build',
      chatAccessRequired: [{ gatekeeperId: 7, vendorId: 'github', reason: 'notChosen' }],
    },
  ]
  state.api = {
    listWorkspaces: async () => listed,
    whoami: async () => ({ type: 'user', id: 'me', name: 'Me' }),
  }
  const base = createRootRoute({ component: () => <Toasty><GadgetList showHeader={false} /></Toasty> })
  const router = createRouter({ routeTree: base, history: createMemoryHistory({ initialEntries: ['/'] }) })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => { await router.load(); root!.render(<RouterProvider router={router} />) })

  const pausedMark = (id: string) => host!.querySelector(`a[href="/workspace/${id}"]`)!
    .querySelector(`[role="img"][aria-label="${CHATS_PAUSED}"]`)
  expect(pausedMark('shared')?.getAttribute('title')).toBe(CHATS_PAUSED)
  expect(pausedMark('own')).toBeNull()
})
