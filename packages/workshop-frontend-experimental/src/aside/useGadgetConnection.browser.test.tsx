/* eslint-disable react/react-in-jsx-scope */
// A gadget's connection, mounted: what its page's asking to show one of its runs does.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { WorkspacesContext, type WorkspacesContextValue } from '@/workspaces/WorkspacesContext'
import type { GadgetConnectionOptions } from './GadgetConnection'
import { useGadgetConnection, type GadgetConnectionHandlers } from './useGadgetConnection'

// What the hook gave the connection, in place of one that connects.
const made = vi.hoisted(() => ({ options: undefined as GadgetConnectionOptions | undefined }))
vi.mock('./GadgetConnection', () => ({
  GadgetConnection: class {
    constructor(_open: unknown, _id: number, options: GadgetConnectionOptions) {
      made.options = options
    }
    start() {}
    stop() {}
    reconnect() {}
    showWith() {}
    subscribe = () => () => {}
    snapshot = { ui: { status: 'loading' }, people: [] }
    getSnapshot = () => this.snapshot
  },
}))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  made.options = undefined
})

afterEach(() => {
  container.remove()
})

const Probe = ({ handlers }: { handlers: GadgetConnectionHandlers }) => {
  useGadgetConnection({ workspaceId: 'w1', workpieceId: 7, type: 'gadget', chatId: 3 }, handlers)
  return null
}

// The workspace's runs, one of which the page names, and the viewer's role there, none for its owner.
const mount = async (role: 'build' | 'use' | undefined, handlers: GadgetConnectionHandlers) => {
  const overseer = { listChats: async () => [{ id: 4 }, { id: 9, chatToken: 'tok-a' }], [Symbol.dispose]: () => {} }
  const session = { api: { openWorkspace: () => overseer }, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting: false } as unknown as ApiSession
  const workspaces = { state: { status: 'ready', workspaces: [role === undefined ? { id: 'w1' } : { id: 'w1', role }] } } as unknown as WorkspacesContextValue
  await act(async () => root.render(
    <ApiContext value={session}>
      <WorkspacesContext value={workspaces}><Probe handlers={handlers} /></WorkspacesContext>
    </ApiContext>,
  ))
  return made.options!.onOpenAgentChat!
}

describe('a page asking to show one of its runs', () => {
  it('goes to the run’s chat for whoever builds in its workspace, while it is in sight', async () => {
    const onOpenAgentChat = vi.fn<NonNullable<GadgetConnectionHandlers['onOpenAgentChat']>>()
    const open = await mount('build', { onEscape: () => {}, shown: () => true, onOpenAgentChat })
    await open('tok-a', { passive: false }, new AbortController().signal)
    expect(onOpenAgentChat).toHaveBeenCalledWith({ workspaceId: 'w1', workpieceId: 7, chatId: 9, passive: false })
    await open('tok-a', { passive: true }, new AbortController().signal)
    expect(onOpenAgentChat).toHaveBeenLastCalledWith({ workspaceId: 'w1', workpieceId: 7, chatId: 9, passive: true })
    await expect(open('tok-b', { passive: false }, new AbortController().signal)).rejects.toThrow('No such chat.')
  })

  it('goes to the run’s chat for its workspace’s owner, listed with no role', async () => {
    const onOpenAgentChat = vi.fn<NonNullable<GadgetConnectionHandlers['onOpenAgentChat']>>()
    await (await mount(undefined, { onEscape: () => {}, shown: () => true, onOpenAgentChat }))('tok-a', { passive: false }, new AbortController().signal)
    expect(onOpenAgentChat).toHaveBeenCalledWith({ workspaceId: 'w1', workpieceId: 7, chatId: 9, passive: false })
  })

  it('does nothing for whoever only uses it, while it is hidden, or once its page has gone', async () => {
    const onOpenAgentChat = vi.fn<NonNullable<GadgetConnectionHandlers['onOpenAgentChat']>>()
    await (await mount('use', { onEscape: () => {}, shown: () => true, onOpenAgentChat }))('tok-a', { passive: false }, new AbortController().signal)
    await act(async () => root.unmount())
    root = createRoot(container)
    await (await mount('build', { onEscape: () => {}, shown: () => false, onOpenAgentChat }))('tok-a', { passive: false }, new AbortController().signal)
    await act(async () => root.unmount())
    root = createRoot(container)
    const gone = new AbortController()
    gone.abort()
    await (await mount('build', { onEscape: () => {}, shown: () => true, onOpenAgentChat }))('tok-a', { passive: false }, gone.signal)
    expect(onOpenAgentChat).not.toHaveBeenCalled()
  })
})
