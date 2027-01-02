/* eslint-disable react/react-in-jsx-scope */
// A workspace as an admin looks into it, in Chromium: what a grant the workspace lists is said
// to let admins do, which depends on the level the deployment is at.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AdminAccessGrant, AdminSettingsView, AdminWorkspaceAccess, AdminWorkspaceDescription, AiChatMetadata } from '@gadgets/workshop-shared/api'
import type { AdminCapability } from '../AdminContext'
import { WorkspaceInspection } from './WorkspaceInspection'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const HOUR = 3_600_000
const RITA = { type: 'user', id: 'rita@example.test', name: 'Rita Reporter' } as const

// The deployment's settings at a level, as a backend with the audit log sends them.
const settingsAt = (effective: AdminWorkspaceAccess, superAdmin?: boolean) => ({
  adminWorkspaceAccess: { effective, chosen: effective, max: 'content' }, adminAuditRetentionDays: { effective: 365, chosen: 365, min: 90 },
  resourceVendors: [], ...(superAdmin !== undefined && { superAdmin }),
}) as unknown as AdminSettingsView

const GRANT: AdminAccessGrant = {
  id: 'owner-1', level: 'content', source: 'owner', scope: 'workspace', grantedBy: { id: RITA.id, name: RITA.name },
  grantedAt: new Date(Date.now() - HOUR), expiresAt: new Date(Date.now() + 40 * HOUR),
}

// A deployment with one workspace, which lists `grants`.
const fakeAdmin = (grants: AdminAccessGrant[]) => {
  const view = {
    describe: async () => ({
      id: 'ws-1', title: 'Quarterly numbers', totalCost: 0, containsRestrictedData: false, ownerInvitesOnly: false, owner: RITA,
      collaborators: [], access: 'metadata', workpieces: [], grants, expiresAt: new Date(Date.now() + HOUR),
    }) as unknown as AdminWorkspaceDescription,
    getDiagnostics: () => new Promise<never>(() => {}),
    listChats: async () => [{ id: 4, title: 'Chart from the Q3 sheet', started: new Date(), lastActive: new Date(), mode: 'review' }] as unknown as AiChatMetadata[],
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  }
  return { inspectWorkspace: () => view } as unknown as AdminCapability
}

const show = async (admin: AdminCapability, settings: AdminSettingsView | undefined) => {
  await act(async () => root.render(
    <WorkspaceInspection admin={admin} workspaceId="ws-1" reason="Feedback report r-1" settings={settings} onOpen={() => {}} />,
  ))
  await vi.waitFor(() => expect(container.textContent).toContain('What admins can see'))
}

const openTab = async (name: string) => {
  const tab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((element) => element.textContent?.trim() === name)!
  await act(async () => tab.click())
}

it('says a live grant lets admins read content while the deployment is at Content', async () => {
  await show(fakeAdmin([GRANT]), settingsAt('content'))
  expect(container.textContent).toContain('Content until')
  await openTab('Chats')
  await vi.waitFor(() => expect(container.textContent).toContain('A grant lets admins read them until'))
})

it('does not say a grant on record makes content readable while the deployment is below Content', async () => {
  await show(fakeAdmin([GRANT]), settingsAt('metadata'))
  // The grant is said, with why it lets nobody read.
  expect(container.textContent).toContain('Given by Rita Reporter, until')
  expect(container.textContent).toContain('reading a workspace’s content is turned off on this deployment')
  expect(container.textContent).not.toContain('Content until')

  await openTab('Chats')
  await vi.waitFor(() => expect(container.textContent).toContain('Messages, files and attachments are withheld.'))
  expect(container.textContent).not.toContain('A grant lets admins read them')
  // Nothing can be asked for either, below Content.
  expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Ask to read content')).toBe(false)
})

it('says the grant without saying what it lets admins do until the level is known', async () => {
  await show(fakeAdmin([GRANT]), undefined)
  expect(container.textContent).toContain('Given by Rita Reporter, until')
  expect(container.textContent).not.toContain('Content until')
  expect(container.textContent).not.toContain('turned off')
})

const button = (name: string) => [...document.querySelectorAll('button')].find((element) => element.textContent?.trim() === name)

it('tells a super admin that asking gives every admin access at once, and anyone else that a super admin decides', async () => {
  await show(fakeAdmin([]), settingsAt('content', true))
  await openTab('Chats')
  await vi.waitFor(() => expect(button('Let admins read content')).toBeDefined())
  expect(button('Ask to read content')).toBeUndefined()
  await act(async () => button('Let admins read content')!.click())
  await vi.waitFor(() => expect(document.body.textContent).toContain('this is approved as you ask'))
  expect(button('Let admins read')).toBeDefined()
  expect(document.body.textContent).not.toContain('A super admin decides')
})

it('asks, for an admin who is not a super admin', async () => {
  await show(fakeAdmin([]), settingsAt('content', false))
  await openTab('Chats')
  await vi.waitFor(() => expect(button('Ask to read content')).toBeDefined())
  await act(async () => button('Ask to read content')!.click())
  await vi.waitFor(() => expect(document.body.textContent).toContain('A super admin decides.'))
  expect(button('Ask')).toBeDefined()
})
