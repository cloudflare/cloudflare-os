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
import { AdminCapabilityProvider, AdminProvider, type AdminCapability } from './AdminContext'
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

it('takes what was said of a batch away with its results, and writes out an address that could not be copied', async () => {
  const held = request({ id: 'request-0', workspaceId: STANDUP.id, state: 'approved', resolvedAt: new Date(), transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false } })
  const admin = await show(fakeAdmin([held]))
  // The clipboard refuses: the address the short label stands for is written out beside it.
  const refused = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
  await userEvent.click(page.getByRole('button', { name: 'Copy the handoff link for Standup notes' }))
  await expect.element(page.getByRole('textbox', { name: 'Copy the handoff link for Standup notes: what could not be copied' })).toHaveValue(`${window.location.origin}/workspace/${STANDUP.id}`)
  // Said, for whoever cannot see the field appear.
  await expect.poll(() => container.textContent).toContain('Couldn’t copy it. It is in the field after this button, to select and copy.')
  refused.mockRestore()
  // Each row's checkbox and Transfer button are described by its workspace's id.
  const box = page.getByRole('checkbox', { name: 'Select Standup notes' }).element()
  expect(document.getElementById(box.getAttribute('aria-describedby') ?? '')?.textContent).toBe(STANDUP.id)

  await userEvent.click(page.getByRole('button', { name: 'Select all' }))
  await userEvent.click(page.getByRole('button', { name: 'Transfer 2 selected' }))
  await ask('alice@example.test')
  await expect.poll(() => container.textContent).toContain('Each workspace’s result is listed below.')
  await userEvent.click(page.getByRole('button', { name: 'Dismiss' }))
  await expect.poll(() => container.textContent).not.toContain('Each workspace’s result is listed below.')
  expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(2)
})

it('takes whether the admin is a super admin from the settings this connection already read', async () => {
  const admin = fakeAdmin()
  // Read once, as the part opens: a second read that fails is not what the role waits on.
  admin.getSettings.mockResolvedValueOnce({ superAdmin: true } as AdminSettingsView).mockRejectedValue(new Error('unreachable'))
  await show(admin)
  expect(admin.getSettings).toHaveBeenCalledTimes(1)
  expect(container.textContent).not.toContain('Couldn’t check whether you are a super admin')
})

it('approves a waiting transfer after asking, and holds the workspace out of another while the directory lags', async () => {
  const admin = fakeAdmin()
  admin.listContentAccessRequests.mockResolvedValueOnce([request()])
  await show(admin)
  await expect.element(page.getByText('Launch tracker: owen@example.test to alice@example.test')).toBeVisible()
  // A request waiting on it keeps it out of a transfer.
  expect(page.getByRole('checkbox', { name: 'Select Launch tracker' }).element()).toHaveAttribute('aria-disabled', 'true')

  await userEvent.click(page.getByRole('button', { name: 'Approve…' }))
  // The question names the workspace by its id, which two of one title would share nothing else to tell apart.
  await expect.poll(() => document.querySelector('[role="menu"]')?.textContent).toContain('Give Launch tracker (ws-launch) to alice@example.test?')
  await userEvent.click(page.getByRole('menuitem', { name: 'Approve' }))
  await expect.element(page.getByText('Transferred to alice@example.test')).toBeVisible()
  expect(admin.approveOwnershipTransfer).toHaveBeenCalledExactlyOnceWith('request-1')
})

it('keeps a held workspace’s row, and the question an approval asks, within a phone’s width and height', async () => {
  await page.viewport(360, 640)
  try {
    // An id as long as a real one, held for its new owner, with a replacement waiting.
    const long = { ...LAUNCH, id: 'a'.repeat(64) }
    const admin = fakeAdmin([
      // For someone whose id is longer than the phone is wide, which wraps within the row.
      request({ id: 'request-0', workspaceId: long.id, state: 'approved', resolvedAt: new Date(), transfer: { newOwner: `${'e'.repeat(55)}@example.test`, keepPreviousOwner: true, completed: false } }),
      request({ workspaceId: long.id }),
    ])
    admin.listWorkspaces.mockResolvedValue({ workspaces: [long, STANDUP] })
    await show(admin)
    await expect.element(page.getByRole('button', { name: 'Copy the handoff link for Launch tracker' })).toBeVisible()
    expect(page.getByRole('button', { name: 'Copy the handoff link for Launch tracker' }).element().textContent).toBe('Copy handoff link')
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(360)

    // Opened from the keyboard, the question and the buttons are both in view.
    page.getByRole('button', { name: 'Approve…' }).element().focus()
    await userEvent.keyboard('{Enter}')
    await expect.element(page.getByRole('menuitem', { name: 'Approve' })).toBeVisible()
    const question = [...document.querySelectorAll('[role="menu"] p')].find((p) => p.textContent?.startsWith('Give Launch tracker'))!
    await expect.poll(() => question.getBoundingClientRect().top).toBeGreaterThanOrEqual(0)
    expect(page.getByRole('menuitem', { name: 'Approve' }).element().getBoundingClientRect().bottom).toBeLessThanOrEqual(640)

    // What approving does is too long to show whole: Tab reaches it after the buttons, and the keys that scroll then scroll it.
    const consequences = document.querySelector<HTMLElement>('[role="menu"] [data-description]')!
    expect(consequences.scrollHeight).toBeGreaterThan(consequences.clientHeight)
    expect(document.activeElement?.textContent).toBe('Cancel')
    await userEvent.keyboard('{Tab}{Tab}')
    expect(document.activeElement).toBe(consequences)
    await userEvent.keyboard('{End}')
    await expect.poll(() => consequences.scrollTop).toBeGreaterThan(0)
    await userEvent.keyboard('{Tab}')
    expect(document.activeElement?.textContent).toBe('Cancel')
  } finally {
    await page.viewport(1280, 800)
  }
})

it('asks for nothing once a transfer came to be held for the workspace since the list loaded', async () => {
  const admin = await show(fakeAdmin())
  await userEvent.click(page.getByRole('button', { name: 'Transfer Standup notes' }))
  // Approved elsewhere meanwhile: the workspace is held for someone else.
  admin.listContentAccessRequests.mockResolvedValue([request({
    id: 'request-2', workspaceId: STANDUP.id, state: 'approved', resolvedAt: new Date(), transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
  })])
  await ask('bob@example.test')

  await expect.poll(() => dialogText()).toContain('changed since this opened, so nothing was asked for')
  expect(dialogText()).toContain('This replaces the transfer waiting for erin@example.test to open it.')
  expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
  // Asked again, with the replacement in view, it goes through.
  await userEvent.click(page.getByRole('button', { name: 'Transfer', exact: true }))
  await expect.poll(() => admin.requestOwnershipTransfer.mock.calls.length).toBe(1)
})

it('keeps what is written in the transfer dialog while the connection is made again', async () => {
  const admin = fakeAdmin()
  // A connection, whose `api` gives the admin capability, and the one made after it is lost.
  const session = (reconnecting: boolean): ApiSession =>
    ({ ...SESSION, reconnecting, api: { getAdminApi: () => admin } as unknown as ApiSession['api'] })
  const draw = (shown: ApiSession) => act(async () => root.render(
    <ApiContext value={shown}>
      <AdminProvider enabled><AdminWorkspaceSettings /></AdminProvider>
    </ApiContext>,
  ))
  const first = session(false)
  await draw(first)
  await userEvent.click(page.getByRole('button', { name: 'Transfer Standup notes' }))
  await userEvent.fill(page.getByLabelText('New owner'), 'alice@example.test')
  await userEvent.fill(page.getByLabelText('Reason'), 'Its owner moved teams')

  // Lost: nothing can be asked for, and the dialog stays as it was.
  await draw({ ...first, reconnecting: true })
  expect(page.getByLabelText('New owner').element()).toHaveValue('alice@example.test')
  expect(page.getByRole('button', { name: 'Transfer', exact: true }).element()).toBeDisabled()

  // Made again: the lists are read over it, and the same draft can be sent.
  await draw(session(false))
  await expect.poll(() => (page.getByRole('button', { name: 'Transfer', exact: true }).element() as HTMLButtonElement).disabled).toBe(false)
  expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe('Its owner moved teams')
  expect(document.querySelector<HTMLInputElement>('[role="dialog"] input')?.value).toBe('alice@example.test')
})

it('says what came of a decision on coming back to the part it was made in', async () => {
  const admin = fakeAdmin()
  admin.listContentAccessRequests.mockResolvedValue([request()])
  let refuse!: (error: Error) => void
  admin.approveOwnershipTransfer.mockReturnValue(new Promise((_, reject) => { refuse = reject }))
  const draw = (shown: boolean) => act(async () => root.render(
    <ApiContext value={SESSION}>
      <AdminCapabilityProvider admin={admin as unknown as AdminCapability}>
        {shown && <AdminWorkspaceSettings />}
      </AdminCapabilityProvider>
    </ApiContext>,
  ))
  await draw(true)
  await userEvent.click(page.getByRole('button', { name: 'Approve…' }))
  await userEvent.click(page.getByRole('menuitem', { name: 'Approve' }))
  // Another part shows while the approval is on its way, which the server then refuses.
  await draw(false)
  await act(async () => refuse(new Error('Admin writes are off.')))
  await draw(true)

  // A failure the server does not name is a reply that never came.
  await expect.poll(() => container.textContent).toContain('Approval of Launch tracker not confirmed')
})

it('asks for nothing after a reconnect until the new connection has said whether the admin is a super admin', async () => {
  // Not a super admin on the first connection, and promoted by the time of the second.
  const before = fakeAdmin()
  before.getSettings.mockResolvedValue({ superAdmin: false } as AdminSettingsView)
  const after = fakeAdmin()
  let answer!: (view: AdminSettingsView) => void
  after.getSettings.mockReturnValue(new Promise((resolve) => { answer = resolve }))
  const session = (admin: ReturnType<typeof fakeAdmin>): ApiSession =>
    ({ ...SESSION, api: { getAdminApi: () => admin } as unknown as ApiSession['api'] })
  const draw = (shown: ApiSession) => act(async () => root.render(
    <ApiContext value={shown}>
      <AdminProvider enabled><AdminWorkspaceSettings /></AdminProvider>
    </ApiContext>,
  ))
  await draw(session(before))
  await userEvent.click(page.getByRole('button', { name: 'Transfer Standup notes' }))
  await expect.poll(() => dialogText()).toContain('Nothing changes until a super admin approves it.')

  await draw(session(after))
  // The lists have answered, and the role has not: the dialog still says what the last one said.
  await expect.poll(() => after.listContentAccessRequests.mock.calls.length).toBeGreaterThan(0)
  expect((page.getByRole('button', { name: 'Request transfer' }).element() as HTMLButtonElement).disabled).toBe(true)

  await act(async () => answer({ superAdmin: true } as AdminSettingsView))
  await expect.poll(() => dialogText()).toContain('You are a super admin, so this is approved as you ask for it.')
  expect((page.getByRole('button', { name: 'Transfer', exact: true }).element() as HTMLButtonElement).disabled).toBe(false)
})
