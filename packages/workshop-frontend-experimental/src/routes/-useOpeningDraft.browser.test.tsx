/* eslint-disable react/react-in-jsx-scope */
// What home's composer starts with, as the router has it: a prompt link's words and what the page
// before asked for are read once, and are then gone from the address and the history.

import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { promptFromSearch } from '@/chat/promptLink'
import { useOpeningDraft } from './-useOpeningDraft'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

// Home, as far as what it opens with goes: what it read as it was first drawn, as its composer does.
const Home = () => {
  // Typed by hand: the app's own router is the one registered, not this one.
  const { prompt } = home.useSearch() as { prompt?: string }
  const draft = useOpeningDraft(prompt)
  const [opened] = useState(draft)
  return <output>{opened}</output>
}

const rootRoute = createRootRoute()
const home = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search: Record<string, unknown>) => ({
    workspace: typeof search.workspace === 'string' ? search.workspace : undefined,
    prompt: promptFromSearch(search.prompt),
  }),
  component: Home,
})
const routeTree = rootRoute.addChildren([home])

const open = async (history: ReturnType<typeof createMemoryHistory>) => {
  const router = createRouter({ routeTree, history })
  await router.load()
  root.render(<RouterProvider router={router as never} />)
  return router
}

const written = () => container.querySelector('output')?.textContent

it('writes a prompt link’s words once, and leaves home’s own address', async () => {
  const history = createMemoryHistory({ initialEntries: ['/library', '/?prompt=Create%20a%20daily%20brief.&workspace=abc'] })
  const router = await open(history)
  await expect.poll(written).toBe('Create a daily brief.')
  await expect.poll(() => router.state.location.search).toEqual({ workspace: 'abc' })
  expect(history.location.href).toBe('/?workspace=abc')
  // The page is the one that read them: it is not drawn afresh without them.
  expect(written()).toBe('Create a daily brief.')
  // In place: the page before is still the one to go back to.
  history.back()
  await expect.poll(() => router.state.location.pathname).toBe('/library')
})

it('writes what the page before asked for once, which a reload of this step no longer has', async () => {
  const history = createMemoryHistory({ initialEntries: ['/'] })
  history.replace('/?workspace=abc', { draft: 'Connect “Tip Jar” to Stripe', gadgetTitle: 'Tip Jar' } as never)
  const router = await open(history)
  await expect.poll(written).toBe('Connect “Tip Jar” to Stripe')
  await expect.poll(() => router.state.location.state.draft).toBeUndefined()
  // What else the step says stays.
  expect(router.state.location.state.gadgetTitle).toBe('Tip Jar')
  expect(history.location.state).not.toHaveProperty('draft', 'Connect “Tip Jar” to Stripe')
  expect(history.location.href).toBe('/?workspace=abc')
  expect(written()).toBe('Connect “Tip Jar” to Stripe')
})

it('writes nothing where nothing was asked for', async () => {
  const router = await open(createMemoryHistory({ initialEntries: ['/?workspace=abc'] }))
  await expect.poll(() => container.querySelector('output')).not.toBeNull()
  expect(written()).toBe('')
  expect(router.state.location.search).toEqual({ workspace: 'abc' })
})
