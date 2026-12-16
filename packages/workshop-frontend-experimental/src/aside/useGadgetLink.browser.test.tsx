/* eslint-disable react/react-in-jsx-scope */
// What a link page opens to find the gadget its link names, and the workspace it is of.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOpenWorkspaceError, OPEN_WORKSPACE_ERROR_CODES, type WorkpieceSummary, type WorkpiecesSubscriber } from '@gadgets/workshop-shared/api'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { useGadgetLink, type GadgetLinkState } from './useGadgetLink'

const URL_ID = '0123456789abcdef0123456789abcdef'
const BUDGET: WorkpieceSummary = { id: 7, urlId: URL_ID, type: 'gadget', title: 'Budget', commitId: 'c' }

let container: HTMLDivElement
let root: Root
// The page's Try again, as the probe was last drawn with it.
let retry: () => void
const drawn = (again: () => void) => {
  retry = again
}

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const Probe = ({ onDrawn }: { onDrawn: typeof drawn }) => {
  const link = useGadgetLink(URL_ID)
  onDrawn(link.retry)
  return <output>{JSON.stringify(link.state)}</output>
}

// What the page has found, as the probe last said it.
const seen = (): GadgetLinkState => JSON.parse(container.textContent!) as GadgetLinkState

// A session of the workspace `w1` listing `listed`, as a link opens.
const sessionOf = (listed: WorkpieceSummary[], disposed = vi.fn<() => void>()) => ({
  getMetadata: async () => ({ id: 'w1', title: 'Plans', role: 'use' }),
  subscribeToWorkpieces: async (subscriber: WorkpiecesSubscriber) => {
    for (const summary of listed) subscriber.entry(summary)
    subscriber.ready()
    return { [Symbol.dispose]: () => {} }
  },
  [Symbol.dispose]: disposed,
})

// A link that finds nothing, as one only just made does for a moment: every call through it fails as the open did.
const unfound = () => {
  const refuse = () => Promise.reject(createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound))
  return { getMetadata: refuse, subscribeToWorkpieces: refuse, [Symbol.dispose]: () => {} }
}

// An API whose links open each of `sessions` in turn.
const mount = async (...sessions: object[]) => {
  const openGadget = vi.fn<(urlId: string) => object>()
  for (const session of sessions) openGadget.mockReturnValueOnce(session)
  const api = { openWorkspace: vi.fn<() => never>(), openGadget }
  const session = { api, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting: false } as unknown as ApiSession
  await act(async () => root.render(<ApiContext value={session}><Probe onDrawn={drawn} /></ApiContext>))
  return api
}

describe('a link page', () => {
  it('finds the gadget, and the workspace it is of, through its link alone, and lets the session go', async () => {
    const disposed = vi.fn<() => void>()
    const api = await mount(sessionOf([{ ...BUDGET, id: 3, urlId: 'f'.repeat(32) }, BUDGET], disposed))
    expect(seen()).toEqual({ status: 'found', workspaceId: 'w1', gadget: BUDGET })
    expect(api.openGadget).toHaveBeenCalledExactlyOnceWith(URL_ID)
    expect(api.openWorkspace).not.toHaveBeenCalled()
    expect(disposed).toHaveBeenCalled()
  })

  it('says so where the session lists nothing', async () => {
    await mount(sessionOf([]))
    expect(seen()).toEqual({ status: 'failed', description: expect.stringContaining('isn’t shared with you') })
  })

  it('says a link that finds nothing may be too new, and opens it afresh on trying again, as one just made is found a moment later', async () => {
    const api = await mount(unfound(), sessionOf([BUDGET]))
    expect(seen()).toEqual({ status: 'failed', description: expect.stringContaining('too new') })
    await act(async () => retry())
    expect(seen()).toEqual({ status: 'found', workspaceId: 'w1', gadget: BUDGET })
    expect(api.openGadget).toHaveBeenCalledTimes(2)
  })
})
