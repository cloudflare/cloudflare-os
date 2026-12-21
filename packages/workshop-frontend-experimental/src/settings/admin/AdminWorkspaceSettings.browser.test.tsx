/* eslint-disable react/react-in-jsx-scope */
// The admin's Workspaces part in Chromium, over a fake deployment: a transfer asked for from a
// row and what is then said and listed, a transfer approved from the queue and the workspace held
// out of another while the directory lags, and a dialog that asks for nothing once what waits on
// its workspace has changed. What the part works out of the requests is tested plainly
// (`workspaces/transferRequests.test.ts`).

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { AdminApi, AdminContentRequest, AdminSettingsView, AdminWorkspaceRecord } from '@gadgets/workshop-shared/api'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { AdminCapabilityProvider, type AdminCapability } from './AdminContext'
import { AdminWorkspaceSettings } from './AdminWorkspaceSettings'
import '@/styles.css'

const SESSION: ApiSession = {
  api: {} as ApiSession['api'],
  user: { type: 'user', id: 'ada', name: 'Ada' },
  userChanged: () => {},
  reconnecting: false,
}

const OWNER = { id: 'owen@example.test', name: 'Owen' }
const LAUNCH: AdminWorkspaceRecord = { id: 'ws-launch', title: 'Launch tracker', owner: OWNER }
const STANDUP: AdminWorkspaceRecord = { id: 'ws-standup', title: 'Standup notes', owner: OWNER }

const request = (patch: Partial<AdminContentRequest> = {}): AdminContentRequest => ({
  id: 'request-1', workspaceId: LAUNCH.id, workspaceTitle: LAUNCH.title, workspaceOwner: OWNER.id,
  transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true },
  reason: 'Its owner moved teams', requestedBy: 'grace', via: 'api',
  requestedAt: new Date('2026-10-21T11:45:00Z'), expiresAt: new Date('2026-10-22T11:45:00Z'), state: 'pending',
  ...patch,
})

const fakeAdmin = (requests: AdminContentRequest[] = []) => ({
  getSettings: vi.fn<AdminApi['getSettings']>(async () => ({ superAdmin: true }) as AdminSettingsView),
  listWorkspaces: vi.fn<AdminApi['listWorkspaces']>(async () => ({ workspaces: [LAUNCH, STANDUP] })),
  listContentAccessRequests: vi.fn<AdminApi['listContentAccessRequests']>(async () => requests),
  requestOwnershipTransfer: vi.fn<AdminApi['requestOwnershipTransfer']>(async (workspaceId, newOwner, keepPreviousOwner) => request({
    id: `request-${workspaceId}`, workspaceId, state: 'approved', transfer: { newOwner, keepPreviousOwner, completed: true },
  })),
  approveOwnershipTransfer: vi.fn<AdminApi['approveOwnershipTransfer']>(async (id) => request({
    id, state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
  })),
  denyOwnershipTransfer: vi.fn<AdminApi['denyOwnershipTransfer']>(async () => {}),
  [Symbol.dispose]: () => {},
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

const show = async (admin: ReturnType<typeof fakeAdmin>) => {
  await act(async () => root.render(
    <ApiContext value={SESSION}>
      <AdminCapabilityProvider admin={admin as unknown as AdminCapability}>
        <AdminWorkspaceSettings />
      </AdminCapabilityProvider>
    </ApiContext>,
  ))
  await expect.element(page.getByRole('button', { name: 'Transfer Standup notes' })).toBeVisible()
  return admin
}

const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? ''

// Fills in the open dialog and asks.
const ask = async (newOwner: string) => {
  await userEvent.fill(page.getByLabelText('New owner'), newOwner)
  await userEvent.fill(page.getByLabelText('Reason'), 'Its owner moved teams')
  await userEvent.click(page.getByRole('button', { name: 'Transfer', exact: true }))
}

it('transfers a workspace from its row, says what came of it, and lists again', async () => {
  const admin = await show(fakeAdmin())
  await userEvent.click(page.getByRole('button', { name: 'Transfer Launch tracker' }))
  await expect.poll(() => dialogText()).toContain('You are a super admin, so this is approved as you ask for it.')
  await ask('alice@example.test')

  await expect.poll(() => container.textContent).toContain('Transferred Launch tracker: alice@example.test now owns it.')
  expect(admin.requestOwnershipTransfer).toHaveBeenCalledExactlyOnceWith('ws-launch', 'alice@example.test', true, 'Its owner moved teams', OWNER.id)
  // The directory still lists it under the owner it left, so it is not offered again.
  await expect.element(page.getByText('Transferred to alice@example.test')).toBeVisible()
  expect(page.getByRole('button', { name: 'Transfer Launch tracker' }).query()).toBeNull()
  expect(admin.listWorkspaces.mock.calls.length).toBeGreaterThan(1)
})

it('approves a waiting transfer after asking, and holds the workspace out of another while the directory lags', async () => {
  const admin = fakeAdmin()
  admin.listContentAccessRequests.mockResolvedValueOnce([request()])
  await show(admin)
  await expect.element(page.getByText('Launch tracker: owen@example.test to alice@example.test')).toBeVisible()
  // A request waiting on it keeps it out of a transfer.
  expect(page.getByRole('checkbox', { name: 'Select Launch tracker' }).element()).toHaveAttribute('aria-disabled', 'true')

  await userEvent.click(page.getByRole('button', { name: 'Approve…' }))
  await userEvent.click(page.getByRole('menuitem', { name: 'Approve' }))
  await expect.element(page.getByText('Transferred to alice@example.test')).toBeVisible()
  expect(admin.approveOwnershipTransfer).toHaveBeenCalledExactlyOnceWith('request-1')
})

it('asks for nothing once a transfer came to be held for the workspace since the list loaded', async () => {
  const admin = await show(fakeAdmin())
  await userEvent.click(page.getByRole('button', { name: 'Transfer Standup notes' }))
  // Approved elsewhere meanwhile: the workspace is held for someone else.
  admin.listContentAccessRequests.mockResolvedValue([request({
    id: 'request-2', workspaceId: STANDUP.id, state: 'approved', transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
  })])
  await ask('bob@example.test')

  await expect.poll(() => dialogText()).toContain('changed since this opened, so nothing was asked for')
  expect(dialogText()).toContain('This replaces the transfer waiting for erin@example.test to open it.')
  expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
  // Asked again, with the replacement in view, it goes through.
  await userEvent.click(page.getByRole('button', { name: 'Transfer', exact: true }))
  await expect.poll(() => admin.requestOwnershipTransfer.mock.calls.length).toBe(1)
})
