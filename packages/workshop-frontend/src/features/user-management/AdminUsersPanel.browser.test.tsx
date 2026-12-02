/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import type { AdminApi } from '@gadgets/workshop-shared/api'
import { AdminUsersPanel } from './AdminUsersPanel'
import '../../styles.css'

let host: HTMLDivElement | undefined
let root: Root | undefined
afterEach(async () => { await act(async () => root?.unmount()); host?.remove() })

const USERS = [{ id: 'dana@example.com', name: 'Dana Okonkwo', isAdmin: false, token: 'a'.repeat(64) }]

it('unmasks names and emails only once the admin turns the switch on', async () => {
  const admin = {
    listUsers: vi.fn<AdminApi['listUsers']>().mockResolvedValue({ users: USERS }),
  } as unknown as RpcStub<AdminApi>

  const rootRoute = createRootRoute()
  const index = createRoute({ getParentRoute: () => rootRoute, path: '/',
    component: () => <AdminUsersPanel admin={admin} /> })
  const detail = createRoute({ getParentRoute: () => rootRoute, path: '/admin/users/$token',
    component: () => <p>detail</p> })
  const router = createRouter({
    routeTree: rootRoute.addChildren([index, detail]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })

  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => { root!.render(<RouterProvider router={router} />) })
  await act(async () => {})

  expect(host.textContent).not.toContain('dana@example.com')
  await userEvent.click(host.querySelector('[role=switch]')!)
  expect(host.textContent).toContain('dana@example.com')
  expect(host.textContent).toContain('Dana Okonkwo')

  // And back: a reveal is a glance, not a mode you forget you are in.
  await userEvent.click(host.querySelector('[role=switch]')!)
  expect(host.textContent).not.toContain('dana@example.com')
})
