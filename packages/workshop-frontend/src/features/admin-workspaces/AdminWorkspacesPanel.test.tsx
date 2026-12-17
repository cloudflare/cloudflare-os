// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import { ADMIN_GRANT_ERROR_CODES, createAdminGrantError } from '@gadgets/workshop-shared/api'
import type { AdminApi, AdminContentRequest, AdminWorkspaceRecord } from '@gadgets/workshop-shared/api'

const { addToast } = vi.hoisted(() => ({
  addToast: vi.fn<(toast: { title: string; description?: string; variant: string }) => void>(),
}))

vi.mock('@cloudflare/kumo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cloudflare/kumo')>()),
  useKumoToastManager: () => ({ add: addToast }),
}))

import { AdminWorkspacesPanel } from './AdminWorkspacesPanel'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

const OWNER = { id: 'owner@example.test', name: 'Owen' }

const workspace = (id: string, title: string, patch: Partial<AdminWorkspaceRecord> = {}): AdminWorkspaceRecord =>
  ({ id, title, owner: OWNER, ...patch })

const LAUNCH = workspace('ws-launch', 'Launch tracker')
const STANDUP = workspace('ws-standup', 'Standup notes')

const transferRequest = (patch: Partial<AdminContentRequest> = {}): AdminContentRequest => ({
  id: 'request-1',
  workspaceId: LAUNCH.id,
  workspaceTitle: LAUNCH.title,
  workspaceOwner: OWNER.id,
  transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true },
  reason: 'Its owner moved teams',
  requestedBy: 'carol@example.test',
  via: 'api',
  requestedAt: new Date('2026-10-21T11:45:00Z'),
  expiresAt: new Date('2026-10-22T11:45:00Z'),
  state: 'pending',
  ...patch,
})

const fakeAdmin = (workspaces = [LAUNCH, STANDUP], requests: AdminContentRequest[] = []) => ({
  listWorkspaces: vi.fn<AdminApi['listWorkspaces']>(async () => ({ workspaces })),
  listContentAccessRequests: vi.fn<AdminApi['listContentAccessRequests']>(async () => requests),
  requestOwnershipTransfer: vi.fn<AdminApi['requestOwnershipTransfer']>(
    async (workspaceId, newOwner, keepPreviousOwner) => transferRequest({
      id: `request-${workspaceId}`, workspaceId, state: 'approved',
      transfer: { newOwner, keepPreviousOwner, completed: true },
    })),
  approveOwnershipTransfer: vi.fn<AdminApi['approveOwnershipTransfer']>(async (id) => transferRequest({
    id, state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: false },
  })),
  denyOwnershipTransfer: vi.fn<AdminApi['denyOwnershipTransfer']>(async () => {}),
})

const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(() => {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
  element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
})

const click = (element: HTMLElement) => act(async () => { element.click() })

const named = (element: Element) => element.getAttribute('aria-label') ?? element.textContent?.trim()

const buttons = (name: string) => [...document.body.querySelectorAll('button')].filter((b) => named(b) === name)

const button = (name: string) => {
  const [element] = buttons(name)
  if (!element) throw new Error(`no button ${name}`)
  return element
}

// The field labelled `label`, in the dialog when one is open.
const field = <T extends HTMLInputElement | HTMLTextAreaElement>(label: string) => {
  const scope = document.body.querySelector('[role="dialog"]') ?? document.body
  const element = [...scope.querySelectorAll<T>('input, textarea')]
    .find((input) => input.labels?.[0]?.textContent?.includes(label))
  if (!element) throw new Error(`no field ${label}`)
  return element
}

const checkbox = (name: string) => {
  const element = [...document.body.querySelectorAll<HTMLElement>('[role="checkbox"]')]
    .find((box) => named(box) === name)
  if (!element) throw new Error(`no checkbox ${name}`)
  return element
}

// Fills in the open dialog and asks.
const ask = async (newOwner: string, submit = 'Transfer') => {
  await type(field('New owner'), newOwner)
  await type(field<HTMLTextAreaElement>('Reason'), 'Its owner moved teams')
  await click(button(submit))
}

describe('AdminWorkspacesPanel', () => {
  let container: HTMLDivElement
  let root: Root

  const render = async (admin = fakeAdmin(), { userId = 'bob@example.test', superAdmin = true } = {}) => {
    await act(async () => {
      root.render(
        <AdminWorkspacesPanel admin={admin as unknown as RpcStub<AdminApi>} userId={userId} superAdmin={superAdmin} />,
      )
    })
    return admin
  }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    document.body.innerHTML = ''
    addToast.mockClear()
  })

  it('lists the workspaces of the owner searched for', async () => {
    const admin = await render()
    expect(admin.listWorkspaces).toHaveBeenLastCalledWith({ limit: 50 })
    expect(container.textContent).toContain('Launch tracker')

    await type(field('Owner'), ` ${OWNER.id} `)
    await click(button('Search'))
    expect(admin.listWorkspaces).toHaveBeenLastCalledWith({ owner: OWNER.id, limit: 50 })
  })

  it('asks for one transfer per workspace selected, and lists again', async () => {
    const admin = await render()
    await click(checkbox('Select Launch tracker'))
    await click(checkbox('Select Standup notes'))
    await click(button('Transfer 2 selected'))
    await ask('alice@example.test')

    expect(admin.requestOwnershipTransfer.mock.calls).toEqual([
      [LAUNCH.id, 'alice@example.test', true, 'Its owner moved teams', OWNER.id],
      [STANDUP.id, 'alice@example.test', true, 'Its owner moved teams', OWNER.id],
    ])
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(admin.listWorkspaces).toHaveBeenCalledTimes(2)
    expect(addToast).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Transferred 2 workspaces', description: '2 owned by alice@example.test now.', variant: 'success',
    }))
  })

  it('asks for nothing until a new owner and a reason are given', async () => {
    const admin = await render()
    await click(button('Transfer ownership'))
    expect(container.textContent).toContain('Select the workspaces to transfer first.')

    await click(button('Transfer Launch tracker'))
    await click(button('Transfer'))
    expect(document.body.textContent).toContain('Enter the new owner.')
    expect(document.body.textContent).toContain('Enter a reason.')
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
  })

  it('keeps the dialog open on a new owner who has no account, asking for no other workspace', async () => {
    const admin = fakeAdmin()
    admin.requestOwnershipTransfer.mockRejectedValue(
      createAdminGrantError(ADMIN_GRANT_ERROR_CODES.newOwnerNotFound))
    await render(admin)
    await click(checkbox('Select Launch tracker'))
    await click(checkbox('Select Standup notes'))
    await click(button('Transfer 2 selected'))
    await ask('nobody@example.test')

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('No user has that id')
    expect(addToast).not.toHaveBeenCalled()
  })

  it('says a transfer waits for approval when its requester is not a super admin', async () => {
    const admin = fakeAdmin()
    admin.requestOwnershipTransfer.mockImplementation(
      async (workspaceId) => transferRequest({ id: 'request-own', workspaceId }))
    await render(admin, { userId: 'carol@example.test', superAdmin: false })
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test', 'Request transfer')

    expect(addToast).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Requested the transfer of Launch tracker', variant: 'success',
    }))
  })

  it('marks a workspace whose transfer is under way, and takes no other while one waits', async () => {
    const held = transferRequest({
      id: 'request-2', workspaceId: STANDUP.id, state: 'approved',
      transfer: { newOwner: 'alice@example.test', keepPreviousOwner: false, completed: false },
    })
    await render(fakeAdmin([LAUNCH, STANDUP], [transferRequest(), held]))

    expect(container.textContent).toContain('Transfer pending')
    expect(buttons('Transfer Launch tracker')).toEqual([])
    expect(checkbox('Select Launch tracker').getAttribute('aria-disabled')).toBe('true')
    // One held for a new owner to open can be replaced by another.
    expect(container.textContent).toContain('Waiting for alice@example.test to open it')
    expect(buttons('Transfer Standup notes')).toHaveLength(1)
  })

  it('holds a workspace with a content access request waiting out of a transfer, and says why', async () => {
    const { transfer: _none, ...content } = transferRequest({ id: 'request-content' })
    await render(fakeAdmin([LAUNCH, STANDUP], [content]))

    expect(container.textContent).toContain('Content request pending')
    expect(container.textContent).not.toContain('Transfers waiting for approval')
    expect(buttons('Transfer Launch tracker')).toEqual([])
    expect(buttons('Transfer Standup notes')).toHaveLength(1)
  })

  it('says so when the waiting requests cannot be listed, and lists them on a retry', async () => {
    const admin = fakeAdmin([LAUNCH], [transferRequest()])
    admin.listContentAccessRequests.mockRejectedValueOnce(new Error('unreachable'))
    await render(admin)
    expect(container.textContent).toContain('Couldn’t load which transfers are waiting')
    expect(container.textContent).toContain('Launch tracker')

    await click(button('Retry'))
    expect(container.textContent).not.toContain('Couldn’t load which transfers are waiting')
    expect(container.textContent).toContain('Transfers waiting for approval')
  })

  it('names the workspaces it will transfer, and keeps the draft of a reason that is too long', async () => {
    const admin = await render()
    await click(checkbox('Select Launch tracker'))
    await click(checkbox('Select Standup notes'))
    await click(button('Transfer 2 selected'))
    const chosen = document.body.querySelector('[aria-label="Workspaces to transfer"]')
    expect(chosen?.textContent).toContain('Launch tracker')
    expect(chosen?.textContent).toContain(STANDUP.id)

    await type(field('New owner'), 'alice@example.test')
    await type(field<HTMLTextAreaElement>('Reason'), 'x'.repeat(501))
    await click(button('Transfer'))
    expect(document.body.textContent).toContain('Keep the reason to 500 characters or fewer.')
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    expect(field('New owner').value).toBe('alice@example.test')
  })

  it('moves focus to the tab’s heading when a decision takes the last waiting transfer away', async () => {
    const admin = fakeAdmin([LAUNCH], [transferRequest()])
    await render(admin)
    admin.listContentAccessRequests.mockResolvedValue([])
    const approve = button('Approve')
    approve.focus()
    await click(approve)

    expect(container.textContent).not.toContain('Transfers waiting for approval')
    expect(document.activeElement?.textContent).toBe('Workspaces')
  })

  it('still shows a transfer as held after a later request for the workspace was denied', async () => {
    await render(fakeAdmin([STANDUP], [
      transferRequest({
        id: 'request-2', workspaceId: STANDUP.id, state: 'approved', requestedAt: new Date('2026-10-21T10:00:00Z'),
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: false, completed: false },
      }),
      transferRequest({
        id: 'request-3', workspaceId: STANDUP.id, state: 'denied', requestedAt: new Date('2026-10-21T11:00:00Z'),
        transfer: { newOwner: 'bob@example.test', keepPreviousOwner: false },
      }),
    ]))

    expect(container.textContent).toContain('Waiting for alice@example.test to open it')
  })

  it('takes the rows away while a new search is on its way', async () => {
    const admin = await render()
    let answer!: (page: { workspaces: AdminWorkspaceRecord[] }) => void
    admin.listWorkspaces.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    await type(field('Owner'), 'someone-else@example.test')
    await click(button('Search'))

    expect(container.textContent).not.toContain('Launch tracker')
    expect(button('Transfer ownership').disabled).toBe(true)
    await act(async () => answer({ workspaces: [STANDUP] }))
    expect(container.textContent).toContain('Standup notes')
  })

  it('shows no transfer as under way once the workspace has left the owner it was held for', async () => {
    const taken = workspace(STANDUP.id, STANDUP.title, { owner: { id: 'alice@example.test', name: 'Alice' } })
    await render(fakeAdmin([taken], [
      transferRequest({
        id: 'request-2', workspaceId: STANDUP.id, state: 'approved',
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: false, completed: false },
      }),
    ]))

    expect(container.textContent).not.toContain('Waiting for')
    expect(buttons('Transfer Standup notes')).toHaveLength(1)
  })

  it('says so, as an error, when a transfer the workspace refused comes back failed', async () => {
    const admin = fakeAdmin()
    admin.requestOwnershipTransfer.mockImplementation(async (workspaceId) => transferRequest({
      id: 'request-failed', workspaceId, state: 'failed', error: 'This workspace changed owner.',
    }))
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')

    // Not "not transferred": an answer that never came leaves that unknown.
    expect(addToast.mock.calls).toEqual([[{
      title: 'Transfer not confirmed: Launch tracker', description: 'This workspace changed owner.', variant: 'error',
    }]])
  })

  it('stops asking once a refusal is not about the workspace asked for', async () => {
    const admin = fakeAdmin()
    admin.requestOwnershipTransfer.mockRejectedValue(new Error('connection lost'))
    await render(admin)
    await click(checkbox('Select Launch tracker'))
    await click(checkbox('Select Standup notes'))
    await click(button('Transfer 2 selected'))
    await ask('alice@example.test')

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(1)
    expect(addToast).toHaveBeenCalledTimes(1)
  })

  it('offers a pending transfer’s approval to a super admin, its new owner included', async () => {
    const admin = await render(fakeAdmin([LAUNCH], [transferRequest()]), { userId: 'alice@example.test' })
    await click(button('Approve'))
    expect(admin.approveOwnershipTransfer).toHaveBeenCalledWith('request-1')
    expect(addToast).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Approved: Launch tracker',
      description: 'It becomes alice@example.test’s once they open it and confirm their accounts, within ' +
        '24 hours. It is not in their list until then, so send them its link.',
    }))
  })

  it('lets any admin deny a pending transfer', async () => {
    const admin = await render(
      fakeAdmin([LAUNCH], [transferRequest()]), { userId: 'dave@example.test', superAdmin: false })
    expect(buttons('Approve')).toEqual([])
    await click(button('Deny'))
    expect(admin.denyOwnershipTransfer).toHaveBeenCalledWith('request-1')
  })
})
