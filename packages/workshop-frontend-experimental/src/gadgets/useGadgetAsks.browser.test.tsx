/* eslint-disable react/react-in-jsx-scope */
// A gadget's asks, mounted: each workspace it opens is let go, however the gadget and the API change.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AsideOutput } from '@/aside/asideItems'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import type { AsksOverseer } from './GadgetAsks'
import { useGadgetAsks } from './useGadgetAsks'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  container.remove()
})

type FakeApi = { openWorkspace: (workspaceId: string) => AsksOverseer }

// A connection's API, whose every workspace opened, and its subscription, says when it is let go.
const fakeApi = (name: string, released: string[]) => {
  const openWorkspace = vi.fn<(workspaceId: string) => AsksOverseer>((workspaceId) => ({
    getGadget: () => ({ listBindings: async () => [], [Symbol.dispose]: () => {} }),
    subscribeToActions: async () => ({ [Symbol.dispose]: () => void released.push(`${name}/${workspaceId} lease`) }),
    listActions: async () => ({ entries: [] }),
    listChats: async () => [],
    approveAction: async () => {},
    rejectAction: async () => {},
    setAutoApprovedActionKind: async () => {},
    removeAutoApprovedActionKind: async () => {},
    onRpcBroken: () => {},
    [Symbol.dispose]: () => void released.push(`${name}/${workspaceId}`),
  }))
  return { openWorkspace }
}

const Probe = ({ output }: { output: AsideOutput }) => {
  useGadgetAsks(output, { enabled: true, chatInSight: false, restricted: false })
  return null
}

it('opens each workspace once and lets each go, when a new gadget is shown on a new API at once', async () => {
  const released: string[] = []
  const first = fakeApi('first', released)
  const second = fakeApi('second', released)
  const render = (api: FakeApi, output: AsideOutput) => {
    const session = { api, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting: false } as unknown as ApiSession
    return act(async () => root.render(<ApiContext value={session}><Probe output={output} /></ApiContext>))
  }

  await render(first, { workspaceId: 'w1', workpieceId: 7, type: 'gadget' })
  await render(second, { workspaceId: 'w2', workpieceId: 8, type: 'gadget' })
  await act(async () => root.unmount())
  // The subscription is let go once its lease has come back.
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, 0)
  await promise

  expect(first.openWorkspace).toHaveBeenCalledOnce()
  expect(second.openWorkspace).toHaveBeenCalledOnce()
  expect(released.toSorted()).toEqual(['first/w1', 'first/w1 lease', 'second/w2', 'second/w2 lease'])
})
