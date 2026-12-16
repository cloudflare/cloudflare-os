// The app's routes, with the old Workshop's addresses as the router takes them.

import { createMemoryHistory, createRouter } from '@tanstack/react-router'
import { describe, expect, it } from 'vitest'
import { routeTree } from '../routeTree.gen'

const opened = async (href: string) => {
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [href] }) })
  await router.load()
  return router
}

// What the page an address names takes from it, which is what it then writes back.
const taken = async (href: string) => (await opened(href)).state.matches.at(-1)!.search

describe('old addresses', () => {
  it('takes a classic workspace share link to the gadget with its key', async () => {
    const router = await opened('/workspace/abc?w=3#share=k3y')
    const { pathname, search, hash } = router.state.location
    expect({ pathname, search, hash }).toEqual({ pathname: '/workspace/abc', search: { open: '3' }, hash: 'share=k3y' })
    expect(router.history.location.hash).toBe('#share=k3y')
  })

  it('opens a link to one gadget alone where it is, its link page, with its key and its spot', async () => {
    const urlId = '0123456789abcdef0123456789abcdef'
    const router = await opened(`/gadget/${urlId}?at=cell%2FB7#share=k3y`)
    const { pathname, search, hash } = router.state.location
    expect({ pathname, search, hash }).toEqual({ pathname: `/gadget/${urlId}`, search: { at: 'cell/B7' }, hash: 'share=k3y' })
    expect(router.state.matches.at(-1)!.routeId).toBe('/_app/gadget/$linkId')
    expect(router.history.location.hash).toBe('#share=k3y')
  })

  it('takes a workspace from its oldest address, which is no link page, with what it showed and its key', async () => {
    const workspaceId = 'a'.repeat(64)
    const router = await opened(`/gadget/${workspaceId}?w=3#share=k3y`)
    const { pathname, search, hash } = router.state.location
    expect({ pathname, search, hash }).toEqual({ pathname: `/workspace/${workspaceId}`, search: { open: '3' }, hash: 'share=k3y' })
    expect(router.state.matches.at(-1)!.routeId).toBe('/_app/workspace/$workspaceId/')
    expect(router.state.matches.at(-1)!.params).toMatchObject({ workspaceId })
  })

  it('has no app page for a link id', async () => {
    const router = await opened('/app/abc-0123456789abcdef0123456789abcdef')
    expect(router.state.matches.find(({ routeId }) => routeId === '/_app/app/$itemId')?.status).toBe('notFound')
  })

  it('shows a template’s shared link outside the signed-in app', async () => {
    const router = await opened('/blueprint/b-1')
    expect(router.state.location.pathname).toBe('/blueprint/b-1')
    expect(router.state.matches.map(({ routeId }) => routeId)).toEqual(['__root__', '/blueprint/$templateId'])
  })

  it('opens the old audit log narrowed as its address said', async () => {
    const router = await opened('/admin?tab=audit&kind=grant&admin=ada&pending=true&exposed=nothing')
    const { pathname, search } = router.state.location
    expect({ pathname, search }).toEqual({ pathname: '/settings', search: { section: 'admin-audit', admin: 'ada', kind: 'grant', pending: true } })
  })

  it('opens the old AI models page as the models part of the settings', async () => {
    const router = await opened('/providers')
    const { pathname, search } = router.state.location
    expect({ pathname, search }).toEqual({ pathname: '/settings', search: { section: 'models' } })
  })

  it('opens a gatekeeper’s app where the old address was in it', async () => {
    const router = await opened('/gatekeepers/context/collections/c1')
    expect(router.state.location.pathname).toBe('/apps/context/collections/c1')
  })

  it('takes a classic link to a spot in a gadget to that spot, beside the chat it was beside', async () => {
    const router = await opened('/workspace/abc?chat=3&w=41&at=sheet%2Fq3%2Fcell%2FB7')
    const { pathname, search } = router.state.location
    expect({ pathname, search }).toEqual({ pathname: '/workspace/abc/chat/3', search: { open: '41', at: 'sheet/q3/cell/B7' } })
  })
})

describe('where the user is in a gadget shown', () => {
  it('is in the address of each page that shows one: beside a chat, a new chat or a workspace, and as its own page', async () => {
    for (const href of ['/workspace/abc/chat/3?open=41&at=cell%2FB7', '/workspace/abc?open=41&at=cell%2FB7', '/?workspace=abc&open=41&at=cell%2FB7']) {
      expect(await taken(href)).toMatchObject({ open: '41', at: 'cell/B7' })
    }
    expect(await taken('/app/abc-41?at=cell%2FB7')).toEqual({ at: 'cell/B7' })
    expect(await taken('/library/abc-41?chat=3&at=cell%2FB7')).toEqual({ chat: 3, at: 'cell/B7' })
  })

  it('is nothing with no gadget shown, or as no gadget could have said it', async () => {
    expect(await taken('/workspace/abc/chat/3?at=cell%2FB7')).toEqual({})
    expect(await taken('/?at=cell%2FB7')).toEqual({})
    expect(await taken(`/workspace/abc/chat/3?open=41&at=${'a'.repeat(257)}`)).toEqual({ open: '41' })
    expect(await taken('/workspace/abc/chat/3?open=41&at=12')).toEqual({ open: '41' })
  })
})
