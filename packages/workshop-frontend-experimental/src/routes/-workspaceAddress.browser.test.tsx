// A workspace's pages, as the router reads and writes their address: by the workspace's url id
// wherever this browser knows it, and always as the workspace's id to what is on the page.

import { createMemoryHistory, createRouter, type AnyRouter } from '@tanstack/react-router'
import { describe, expect, it } from 'vitest'
import { openByWorkspaceId, showWorkspaceUrlId } from '@/workspaces/workspaceAddress'
import { rememberWorkspaceUrlId } from '@/workspaces/workspaceUrlIds'
import { routeTree } from '../routeTree.gen'

const hex = (digits: number) => Array.from(crypto.getRandomValues(new Uint8Array(digits / 2)), (byte) => byte.toString(16).padStart(2, '0')).join('')

// A workspace this browser has never seen, which what it learns of is kept by: its id, and what its address names it by.
const workspace = () => ({ id: hex(64), urlId: hex(22) })

const opened = async (href: string) => {
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [href] }) })
  await router.load()
  return router
}

// Where the router is, and what the page there is given.
const at = (router: AnyRouter) => {
  const { pathname, search, hash } = router.state.location
  return { pathname, search, hash, params: { ...router.state.matches.at(-1)!.params } }
}

describe('a workspace’s address', () => {
  it('is read as the workspace’s id on each of its pages, by its url id once that is known', async () => {
    const { id, urlId } = workspace()
    rememberWorkspaceUrlId(id, urlId)
    for (const page of ['', '/chat/5', '/chat/5/settings', '/agent/a1']) {
      expect(at(await opened(`/workspace/${urlId}${page}`))).toMatchObject({ pathname: `/workspace/${urlId}${page}`, params: { workspaceId: id } })
      expect(at(await opened(`/workspace/${id}${page}`))).toMatchObject({ params: { workspaceId: id } })
    }
  })

  it('is written by the workspace’s url id once that is known, and by its id until then', async () => {
    const { id, urlId } = workspace()
    const router = await opened('/')
    const chat = () => router.buildLocation({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId: id, chatId: 5 }, search: { open: 'file-a' }, hash: 'here' }).href
    expect(chat()).toBe(`/workspace/${id}/chat/5?open=file-a#here`)
    rememberWorkspaceUrlId(id, urlId)
    expect(chat()).toBe(`/workspace/${urlId}/chat/5?open=file-a#here`)
    expect(router.buildLocation({ to: '/workspace/$workspaceId', params: { workspaceId: id } }).href).toBe(`/workspace/${urlId}`)
  })

  it('names the open workspace by its url id in place once that is learned, the rest of it and the page as they were', async () => {
    const { id, urlId } = workspace()
    const router = await opened(`/workspace/${id}/chat/5?open=file-a#here`)
    // Nothing to write while it is yet to be learned.
    expect(showWorkspaceUrlId(router, id)).toBeUndefined()
    rememberWorkspaceUrlId(id, urlId)
    await showWorkspaceUrlId(router, id)
    expect(at(router)).toEqual({ pathname: `/workspace/${urlId}/chat/5`, search: { open: 'file-a' }, hash: 'here', params: { workspaceId: id, chatId: 5 } })
    expect(router.history.length).toBe(1)
    // Written already, it is left alone.
    expect(showWorkspaceUrlId(router, id)).toBeUndefined()
  })

  it('is read as it is by a url id yet to be learned, and as the workspace’s id once that is, back at the same address', async () => {
    const { id, urlId } = workspace()
    const router = await opened(`/workspace/${urlId}/chat/5?open=file-a#here`)
    expect(at(router).params).toEqual({ workspaceId: urlId, chatId: 5 })
    rememberWorkspaceUrlId(id, urlId)
    await openByWorkspaceId(router, urlId, id)
    expect(at(router)).toMatchObject({ pathname: `/workspace/${id}/chat/5`, params: { workspaceId: id, chatId: 5 } })
    await showWorkspaceUrlId(router, id)
    expect(at(router)).toEqual({ pathname: `/workspace/${urlId}/chat/5`, search: { open: 'file-a' }, hash: 'here', params: { workspaceId: id, chatId: 5 } })
    expect(router.history.length).toBe(1)
  })

  it('goes on from a url id an address spells with an escape, which the router reads as the same', async () => {
    const id = hex(64), urlId = `a${hex(22).slice(1)}`
    const router = await opened(`/workspace/%61${urlId.slice(1)}/chat/5?open=file-a`)
    expect(at(router).params).toEqual({ workspaceId: urlId, chatId: 5 })
    rememberWorkspaceUrlId(id, urlId)
    await openByWorkspaceId(router, urlId, id)
    expect(at(router)).toMatchObject({ pathname: `/workspace/${id}/chat/5`, search: { open: 'file-a' }, params: { workspaceId: id, chatId: 5 } })
  })

  it('starts no chat from a link by a url id yet to be learned until it is, then in that workspace', async () => {
    const { id, urlId } = workspace()
    const router = await opened(`/workspace/${urlId}/new?open=file-a`)
    // Home would take the url id for no workspace of the user's, and start a new one.
    expect(at(router).pathname).toBe(`/workspace/${urlId}/new`)
    rememberWorkspaceUrlId(id, urlId)
    await openByWorkspaceId(router, urlId, id)
    expect(at(router)).toMatchObject({ pathname: '/', search: { workspace: id, open: 'file-a' } })
  })
})
