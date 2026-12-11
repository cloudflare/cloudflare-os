/* eslint-disable react/react-in-jsx-scope */
// What a link page opens to find the gadget its link names.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkpieceSummary, WorkpiecesSubscriber, WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { useGadgetLink, type GadgetLinkState } from './useGadgetLink'

const URL_ID = '0123456789abcdef0123456789abcdef'
const BUDGET: WorkpieceSummary = { id: 7, urlId: URL_ID, type: 'gadget', title: 'Budget', commitId: 'c' }

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const Probe = () => <output>{JSON.stringify(useGadgetLink({ workspaceId: 'w1', urlId: URL_ID }).state)}</output>

// What the page has found, as the probe last said it.
const seen = (): GadgetLinkState => JSON.parse(container.textContent!) as GadgetLinkState

// An API whose links open a session with `metadata`, listing `listed`.
const mount = async (metadata: Partial<WorkspaceMetadata>, listed: WorkpieceSummary[]) => {
  const disposed = vi.fn<() => void>()
  const overseer = {
    getMetadata: async () => ({ id: 'w1', title: 'Planning', ...metadata }),
    subscribeToWorkpieces: async (subscriber: WorkpiecesSubscriber) => {
      for (const summary of listed) subscriber.entry(summary)
      subscriber.ready()
      return { [Symbol.dispose]: () => {} }
    },
    [Symbol.dispose]: disposed,
  }
  const api = { openWorkspace: vi.fn<() => never>(), openGadget: vi.fn<(id: string, urlId: string) => typeof overseer>(() => overseer) }
  const session = { api, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting: false } as unknown as ApiSession
  await act(async () => root.render(<ApiContext value={session}><Probe /></ApiContext>))
  return { api, disposed }
}

describe('a link page', () => {
  it('finds the gadget through its link alone, never its workspace, and lets the session go', async () => {
    const { api, disposed } = await mount({ role: 'use', owner: { type: 'user', id: 'grace', name: 'Grace' } }, [BUDGET])
    expect(seen()).toEqual({ status: 'shared', gadget: BUDGET })
    expect(api.openGadget).toHaveBeenCalledWith('w1', URL_ID)
    expect(api.openWorkspace).not.toHaveBeenCalled()
    expect(disposed).toHaveBeenCalled()
  })

  it('is the owner’s where the link gave them the whole workspace, for the page to send them to its own', async () => {
    await mount({}, [{ ...BUDGET, id: 3, urlId: 'f'.repeat(32) }, BUDGET])
    expect(seen()).toEqual({ status: 'owned', gadget: BUDGET })
  })

  it('finds nothing where the session lists nothing', async () => {
    await mount({ role: 'use' }, [])
    expect(seen()).toEqual({ status: 'missing' })
  })
})
