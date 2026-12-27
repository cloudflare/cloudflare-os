/* eslint-disable react/react-in-jsx-scope */
// What a workspace's page opens to find which workspace its address names by a url id.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOpenWorkspaceError, OPEN_WORKSPACE_ERROR_CODES } from '@gadgets/workshop-shared/api'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { useWorkspaceUrlId, type WorkspaceUrlIdState } from './useWorkspaceUrlId'
import { rememberWorkspaceUrlId, workspaceIdOf } from './workspaceUrlIds'

const hex = (digits: number) => Array.from(crypto.getRandomValues(new Uint8Array(digits / 2)), (byte) => byte.toString(16).padStart(2, '0')).join('')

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

const Probe = ({ urlId, onDrawn }: { urlId: string; onDrawn: typeof drawn }) => {
  const found = useWorkspaceUrlId(urlId)
  onDrawn(found.retry)
  return <output>{JSON.stringify(found.state)}</output>
}

// What the page has found, as the probe last said it.
const seen = (): WorkspaceUrlIdState => JSON.parse(container.textContent!) as WorkspaceUrlIdState

// The workspace `id`, as opening it gives it.
const sessionOf = (id: string, disposed = vi.fn<() => void>()) => ({ getMetadata: async () => ({ id, title: 'Plans' }), [Symbol.dispose]: disposed })

// An address that finds nothing, as one only just made does for a moment.
const unfound = () => ({ getMetadata: () => Promise.reject(createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound)), [Symbol.dispose]: () => {} })

// An API that opens each of `sessions` in turn, on a page whose address names its workspace by `urlId`.
const mount = async (urlId: string, ...sessions: object[]) => {
  const openWorkspace = vi.fn<(id: string, key?: string) => object>()
  for (const session of sessions) openWorkspace.mockReturnValueOnce(session)
  const session = { api: { openWorkspace }, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting: false } as unknown as ApiSession
  await act(async () => root.render(<ApiContext value={session}><Probe urlId={urlId} onDrawn={drawn} /></ApiContext>))
  return openWorkspace
}

describe('a workspace’s page whose address names it by a url id this browser is yet to learn', () => {
  it('opens the workspace by it once, to find which it is, lets the session go, and knows from then on', async () => {
    const [id, urlId] = [hex(64), hex(22)]
    const disposed = vi.fn<() => void>()
    const openWorkspace = await mount(urlId, sessionOf(id, disposed))
    expect(seen()).toEqual({ status: 'found', workspaceId: id })
    expect(openWorkspace).toHaveBeenCalledExactlyOnceWith(urlId)
    expect(disposed).toHaveBeenCalledOnce()
    expect(workspaceIdOf(urlId)).toBe(id)
  })

  it('says an address that finds nothing is gone, and opens it afresh on trying again, as one just made is found a moment later', async () => {
    const [id, urlId] = [hex(64), hex(22)]
    const openWorkspace = await mount(urlId, unfound(), sessionOf(id))
    expect(seen()).toMatchObject({ status: 'failed', reason: 'gone' })
    expect(workspaceIdOf(urlId)).toBeUndefined()
    await act(async () => retry())
    expect(seen()).toEqual({ status: 'found', workspaceId: id })
    expect(openWorkspace).toHaveBeenCalledTimes(2)
  })

  it('opens nothing where a shared link’s key already opened it, which said which it is', async () => {
    const [id, urlId] = [hex(64), hex(22)]
    rememberWorkspaceUrlId(id, urlId)
    const openWorkspace = await mount(urlId)
    expect(seen()).toEqual({ status: 'found', workspaceId: id })
    expect(openWorkspace).not.toHaveBeenCalled()
  })
})
