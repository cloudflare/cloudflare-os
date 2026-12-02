// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import type { AdminApi } from '@gadgets/workshop-shared/api'
import { AdminUsersPanel } from './AdminUsersPanel'
import { maskIdentity } from './usage'

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove() })

const USERS = [
  { id: 'dana@example.com', name: 'Dana Okonkwo', isAdmin: false, token: 'a'.repeat(64) },
  { id: 'admin@example.com', name: 'Deployment Admin', isAdmin: true, token: 'b'.repeat(64) },
]

function mockAdmin() {
  return { listUsers: vi.fn<AdminApi['listUsers']>().mockResolvedValue({ users: USERS }) }
}

/** The panel links out to the account page, so it needs a router to render in. */
async function render(api: ReturnType<typeof mockAdmin>) {
  const rootRoute = createRootRoute()
  const index = createRoute({ getParentRoute: () => rootRoute, path: '/',
    component: () => <AdminUsersPanel admin={api as unknown as RpcStub<AdminApi>} /> })
  const detail = createRoute({ getParentRoute: () => rootRoute, path: '/admin/users/$token',
    component: () => <p>detail</p> })
  const router = createRouter({
    routeTree: rootRoute.addChildren([index, detail]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await act(async () => { root.render(<RouterProvider router={router} />) })
  await act(async () => {})
}

describe('AdminUsersPanel', () => {
  it('lists every account by handle, with names and emails masked', async () => {
    const api = mockAdmin()
    await render(api)
    // Opens on the whole list: an admin should not have to search to see who exists.
    expect(api.listUsers).toHaveBeenCalled()
    const text = container.textContent ?? ''
    expect(text).toContain('Dana Okonkwo'.slice(0, 1) + '•')
    expect(text).not.toContain('dana@example.com')
    expect(text).not.toContain('Dana Okonkwo')
    // The handle is shown, truncated, and is what the link addresses.
    expect(text).toContain('a'.repeat(12))
    const link = [...container.querySelectorAll('a')]
        .find(node => node.textContent === 'Usage and limits')
    expect(link?.getAttribute('href')).toBe(`/admin/users/${'a'.repeat(64)}`)
    expect(text).toContain('admin')
  })

  it('offers the reveal, which only an admin standing there can use', async () => {
    // The toggle's behaviour needs real pointer input, so it is exercised in the browser suite
    // (AdminUsersPanel.browser.test.tsx). Here: it exists, and is labelled.
    await render(mockAdmin())
    const toggle = container.querySelector('[role=switch][aria-label="Show names and email addresses"]')
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('aria-checked')).toBe('false')
  })
})

describe('maskIdentity', () => {
  it('keeps enough to recognise an account and not enough to read it', () => {
    expect(maskIdentity('dana@example.com')).toBe('d•••@e••••••.com')
    expect(maskIdentity('Dana Okonkwo')).toBe('D•••••••••••')
    // Never leaks a short local part by having nothing to hide behind.
    expect(maskIdentity('a@b.co')).toBe('a••@b••.co')
  })
})
