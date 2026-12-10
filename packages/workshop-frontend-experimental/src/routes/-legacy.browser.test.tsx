// The app's routes, with the old Workshop's addresses as the router takes them.

import { createMemoryHistory, createRouter } from '@tanstack/react-router'
import { describe, expect, it } from 'vitest'
import { routeTree } from '../routeTree.gen'

const opened = async (href: string) => {
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [href] }) })
  await router.load()
  return router
}

describe('old addresses', () => {
  it('takes a classic gadget share link to the gadget with its key', async () => {
    const router = await opened('/workspace/abc?w=3#share=k3y')
    const { pathname, search, hash } = router.state.location
    expect({ pathname, search, hash }).toEqual({ pathname: '/workspace/abc', search: { open: '3' }, hash: 'share=k3y' })
    expect(router.history.location.hash).toBe('#share=k3y')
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
})
