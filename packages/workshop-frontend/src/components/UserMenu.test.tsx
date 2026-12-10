// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ nextUiFlag: true }))
vi.mock('../AuthContext', () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: {}, logout: () => {}, currentUser: null, isAdmin: false }),
}))
vi.mock('../useAvatar', () => ({ useAvatar: () => null }))
vi.mock('../FeatureFlagsContext', () => ({
  useUiFeatureFlag: () => ({ enabled: state.nextUiFlag, loading: false }),
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => () => {} }))

import UserMenu from './UserMenu'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  state.nextUiFlag = true
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

/** Opens the profile menu and returns what it offers. */
const menuItems = async () => {
  await act(async () => root.render(<UserMenu />))
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open profile menu"]')!.click())
  return [...document.body.querySelectorAll('[role="menuitem"]')].map(item => item.textContent?.trim())
}

it('offers the new design in a browser to a user the flag is on for', async () => {
  expect(await menuItems()).toEqual(['Profile', 'Providers', 'Try the new design', 'Sign out'])
})

it('offers nothing of it to a user the flag is off for', async () => {
  state.nextUiFlag = false
  expect(await menuItems()).toEqual(['Profile', 'Providers', 'Sign out'])
})

it('does not offer the new design inside the native app, which it does not support', async () => {
  vi.stubGlobal('cloudflareOSNative', {
    version: 1, isAvailable: () => true, loginReady: () => {}, returnToInstalls: () => {},
  })
  expect(await menuItems()).toEqual(['Profile', 'Providers', 'Sign out'])
})
