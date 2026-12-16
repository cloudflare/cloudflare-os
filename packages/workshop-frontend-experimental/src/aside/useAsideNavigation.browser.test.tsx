/* eslint-disable react/react-in-jsx-scope */
// The spot the address names within a gadget shown, with a router: it is written in place, as
// the gadget's page reports where the user is, and goes with what it is a spot of.

import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { spotFor, validateAsideParam } from './asideItems'
import { useAsideNavigation, useSpotAddress } from './useAsideNavigation'
import type { SpotAddress } from './useGadgetFocus'

// What the page under test was last drawn with.
let spot: SpotAddress
let aside: ReturnType<typeof useAsideNavigation>
const drawn = (address: SpotAddress, navigation: typeof aside) => {
  spot = address
  aside = navigation
}

// What the hooks give, said each time it is drawn.
const Probe = ({ onDrawn }: { onDrawn: typeof drawn }) => {
  onDrawn(useSpotAddress(), useAsideNavigation())
  return null
}

// A page that shows something beside it, as a chat's does.
const root = createRootRoute()
const page = createRoute({
  getParentRoute: () => root,
  path: '/page',
  validateSearch: (search: Record<string, unknown>) => {
    const open = validateAsideParam(search.open)
    return { open, at: spotFor(search, open) }
  },
  component: () => <Probe onDrawn={drawn} />,
})

let container: HTMLDivElement
let mounted: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  mounted = createRoot(container)
})

afterEach(() => {
  mounted.unmount()
  container.remove()
})

const open = async (href: string) => {
  const history = createMemoryHistory({ initialEntries: ['/page', href] })
  const router = createRouter({ routeTree: root.addChildren([page]), history })
  // Not the app's own router, which the hooks are typed for.
  mounted.render(<RouterProvider router={router as never} />)
  await expect.poll(() => spot?.anchor !== undefined || router.state.status === 'idle').toBe(true)
  const search = () => router.state.location.search as { open?: unknown; at?: unknown }
  return { router, history, search }
}

it('reads the spot the address names, and writes one in place, keeping what the page remembers', async () => {
  const { router, history, search } = await open('/page?open=41&at=cell%2FB7')
  await expect.poll(() => spot.anchor).toBe('cell/B7')
  // As showing something beside the page leaves it: the step that hiding it goes back over.
  await router.navigate({ to: '.', search: true, replace: true, state: { asideOpenedHere: true } as never })
  const entries = history.length
  spot.onChange('cell/C1')
  await expect.poll(() => spot.anchor).toBe('cell/C1')
  expect(search()).toMatchObject({ at: 'cell/C1' })
  expect(validateAsideParam(search().open)).toBe('41')
  expect(history.length).toBe(entries)
  expect(router.state.location.state).toMatchObject({ asideOpenedHere: true })
  spot.onChange(undefined)
  await expect.poll(() => spot.anchor).toBeUndefined()
  expect(history.length).toBe(entries)
})

it('keeps the spot while the same thing is shown again, takes one asked for, and drops it for another thing or none', async () => {
  const { search } = await open('/page?open=41&at=cell%2FB7')
  await expect.poll(() => spot.anchor).toBe('cell/B7')
  aside.show('41')
  await expect.poll(() => spot.anchor).toBe('cell/B7')
  aside.show('41', undefined, 'cell/C1')
  await expect.poll(() => spot.anchor).toBe('cell/C1')
  aside.show('42')
  await expect.poll(() => validateAsideParam(search().open)).toBe('42')
  expect(spot.anchor).toBeUndefined()
  aside.show('41', undefined, 'cell/B7')
  await expect.poll(() => spot.anchor).toBe('cell/B7')
  aside.hide()
  await expect.poll(() => search().open).toBeUndefined()
  expect(spot.anchor).toBeUndefined()
})
