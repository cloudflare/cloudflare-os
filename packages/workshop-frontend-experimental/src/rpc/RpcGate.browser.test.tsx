/* eslint-disable react/react-in-jsx-scope */
// The sign-in gate, mounted: what it does with a sign-in it started once it is let go.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ServerConfig } from '@gadgets/workshop-shared/api'
import type { Connection } from './Connection'
import { RpcGate } from './RpcGate'
import { forgetWorkspaceUrlIds, rememberWorkspaceUrlId, workspaceIdOf } from '@/workspaces/workspaceUrlIds'

// Not read yet, so the gate asks its own connection for it.
vi.mock('./serverConfig', () => ({ readServerConfig: () => undefined, useServerConfig: () => undefined }))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  container.remove()
  localStorage.clear()
})

it('signs nobody in on a configuration that arrives after the gate was let go', async () => {
  const config = Promise.withResolvers<ServerConfig>()
  const publicApi = {
    getServerConfig: vi.fn<() => Promise<ServerConfig>>(() => config.promise),
    authenticateFromCfAccess: vi.fn<() => Promise<unknown>>(),
    authenticate: vi.fn<(token: string) => Promise<unknown>>(),
  }
  const snapshot = { publicApi }
  const connection = { subscribe: () => () => {}, getSnapshot: () => snapshot, retryNow: () => {} } as unknown as Connection

  await act(async () => root.render(<RpcGate connection={connection}><p>signed in</p></RpcGate>))
  expect(publicApi.getServerConfig).toHaveBeenCalledOnce()
  // As when moving between `/signup` and the app while the configuration is read.
  await act(async () => root.unmount())

  config.resolve({ authMode: 'cfAccess' } as ServerConfig)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(publicApi.authenticateFromCfAccess).not.toHaveBeenCalled()
  expect(publicApi.authenticate).not.toHaveBeenCalled()
})

it('learns workspace url ids again once a reconnect signs in with a token another tab stored', async () => {
  // Signed out on this page, which stayed, while another tab signed in.
  forgetWorkspaceUrlIds()
  localStorage.setItem('authToken', 'from-another-tab')
  const api = { whoami: async () => ({ type: 'user', id: 'u2', name: 'Uma' }), [Symbol.dispose]: () => {} }
  const publicApi = {
    getServerConfig: async () => ({ authMode: 'token' }) as ServerConfig,
    authenticateFromCfAccess: vi.fn<() => Promise<unknown>>(),
    authenticate: vi.fn<(token: string) => typeof api>(() => api),
  }
  const snapshot = { publicApi }
  const connection = { subscribe: () => () => {}, getSnapshot: () => snapshot, retryNow: () => {} } as unknown as Connection

  await act(async () => root.render(<RpcGate connection={connection}><p>signed in</p></RpcGate>))
  await vi.waitFor(() => expect(container.textContent).toBe('signed in'))
  expect(publicApi.authenticate).toHaveBeenCalledWith('from-another-tab')

  const [workspace, urlId] = ['a'.repeat(64), '0123456789abcdefABCDEF']
  rememberWorkspaceUrlId(workspace, urlId)
  expect(workspaceIdOf(urlId)).toBe(workspace)
  await act(async () => root.unmount())
})
