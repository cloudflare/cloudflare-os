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

import { useState } from 'react'
import { AdminWorkspacesPanel, NO_TRANSFER_OUTCOMES, transferDecided } from './AdminWorkspacesPanel'

// The panel as the admin page holds it: with what it remembers of its transfers kept above it.
const Held = (props: Omit<Parameters<typeof AdminWorkspacesPanel>[0], 'outcomes' | 'onOutcomesChange'>) => {
  const [outcomes, setOutcomes] = useState(NO_TRANSFER_OUTCOMES)
  return <AdminWorkspacesPanel {...props} outcomes={outcomes} onOutcomesChange={setOutcomes} />
}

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

// The decisions on transferRequest(), which each say which transfer they decide.
const APPROVE = 'Approve the transfer of Launch tracker (ws-launch) to alice@example.test'
const DENY = 'Deny the transfer of Launch tracker (ws-launch) to alice@example.test'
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
  // Whether the admin is a super admin, which the tab asks the capability itself.
  getSettings: vi.fn<() => Promise<{ superAdmin: boolean }>>(async () => ({ superAdmin: true })),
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

// The card headed `heading`.
const card = (heading: string) => {
  const element = [...document.body.querySelectorAll('section')]
    .find((section) => section.querySelector('h3')?.textContent?.trim() === heading)
  if (!element) throw new Error(`no card ${heading}`)
  return element
}

// A row's is named with its workspace's id after its title, which `name` may leave out.
const checkbox = (name: string) => {
  const element = [...document.body.querySelectorAll<HTMLElement>('[role="checkbox"]')]
    .find((box) => named(box) === name || named(box)?.startsWith(`${name}, `))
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
    admin.getSettings.mockResolvedValue({ superAdmin })
    await act(async () => {
      root.render(
        <Held admin={admin as unknown as RpcStub<AdminApi>} userId={userId} superAdmin={superAdmin} />,
      )
    })
    return admin
  }

  beforeEach(() => {
    // The day the requests here were made and approved: a held transfer is over a day on.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-21T14:00:00Z') })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    vi.useRealTimers()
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
    // Each was asked for by id before anything was sent, and the list was read again after.
    expect(admin.listWorkspaces.mock.calls.map(([query]) => query?.query)).toEqual([undefined, LAUNCH.id, STANDUP.id, undefined])
    expect(addToast).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Transferred 2 workspaces', variant: 'success',
    }))
    // Each workspace's result stays on the page, and the directory catching up is said on its row.
    const last = card('Last transfer')
    expect(last.textContent).toContain('Launch tracker')
    expect(last.textContent).toContain('alice@example.test now owns it.')
    expect(container.textContent).toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Launch tracker')).toEqual([])
    // Dismissing the results does not offer it again from the owner it has left...
    await click(button('Dismiss'))
    expect(container.textContent).not.toContain('Last transfer')
    expect(buttons('Transfer Launch tracker')).toEqual([])
    // ...and the directory listing its new owner does.
    admin.listWorkspaces.mockResolvedValue({
      workspaces: [workspace(LAUNCH.id, LAUNCH.title, { owner: { id: 'alice@example.test', name: 'Alice' } })],
    })
    await click(button('Refresh'))
    expect(container.textContent).not.toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
    // Given back to the owner it was taken from, by someone else, it is not marked again.
    admin.listWorkspaces.mockResolvedValue({ workspaces: [LAUNCH] })
    await click(button('Refresh'))
    expect(container.textContent).not.toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
  })

  it('shows a transfer held for a workspace whose owner’s id a request keeps only in part', async () => {
    const owner = { id: `${'o'.repeat(300)}@example.test`, name: 'Long' }
    await render(fakeAdmin([workspace(STANDUP.id, STANDUP.title, { owner })], [
      transferRequest({
        id: 'request-2', workspaceId: STANDUP.id, state: 'approved',
        // As an audit record keeps an id that long: its start, and a digest.
        workspaceOwner: `${owner.id.slice(0, 200)}#0123456789abcdef`,
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: false, completed: false },
      }),
    ]))

    expect(container.textContent).toContain('Waiting for alice@example.test to open it')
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

    // Nothing was asked for, so nothing is under way once the dialog is given up.
    await click(button('Cancel'))
    expect(container.textContent).not.toContain('Asking to transfer')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
  })

  it('says a transfer waits for approval when its requester is not a super admin', async () => {
    const admin = fakeAdmin()
    admin.requestOwnershipTransfer.mockImplementation(
      async (workspaceId) => transferRequest({ id: 'request-own', workspaceId }))
    await render(admin, { userId: 'carol@example.test', superAdmin: false })
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test', 'Request transfer')

    expect(addToast).toHaveBeenLastCalledWith({
      title: 'Asked to transfer Launch tracker', description: 'Submitted for a super admin to approve.',
      variant: 'success',
    })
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
    // A workspace held for someone must not be given to another unseen.
    expect(buttons('Transfer Launch tracker')).toEqual([])
    expect(button('Transfer ownership').disabled).toBe(true)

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
    const approve = button(APPROVE)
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
      title: 'Transfer needs attention: Launch tracker',
      description: 'Not confirmed: This workspace changed owner.', variant: 'error',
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
    expect(addToast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: '2 of 2 transfers need attention', variant: 'error' }))
    // A reply that never came is not a refusal, and the workspace not reached is said too.
    const [first, second] = [...card('Last transfer').querySelectorAll('li')].map((li) => li.textContent)
    expect(first).toContain('Not confirmed: the reply never came, so it may have gone through.')
    expect(second).toContain('Not attempted.')
  })

  it('says a request another admin denied before it was approved was not transferred', async () => {
    const admin = fakeAdmin()
    admin.requestOwnershipTransfer.mockImplementation(
      async (workspaceId) => transferRequest({ id: 'request-denied', workspaceId, state: 'denied' }))
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')

    expect(addToast).toHaveBeenLastCalledWith({
      title: 'Transfer needs attention: Launch tracker',
      description: 'Not transferred: another admin denied the request.', variant: 'error',
    })
  })

  it('offers no transfer until the requests waiting on workspaces have answered', async () => {
    const admin = fakeAdmin()
    let answer!: (requests: AdminContentRequest[]) => void
    admin.listContentAccessRequests.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    await render(admin)

    expect(container.textContent).toContain('Launch tracker')
    expect(buttons('Transfer Launch tracker')).toEqual([])
    expect(button('Transfer ownership').disabled).toBe(true)
    expect(checkbox('Select Launch tracker').getAttribute('aria-disabled')).toBe('true')

    await act(async () => answer([transferRequest()]))
    expect(buttons('Transfer Launch tracker')).toEqual([])
    expect(buttons('Transfer Standup notes')).toHaveLength(1)
  })

  it('keeps what was asked for as it was asked while the answer is on its way', async () => {
    const admin = fakeAdmin()
    let refuse!: (err: unknown) => void
    admin.requestOwnershipTransfer.mockReturnValue(new Promise((_resolve, reject) => { refuse = reject }))
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('nobody@example.test')

    expect(field('New owner').disabled).toBe(true)
    expect(field<HTMLTextAreaElement>('Reason').disabled).toBe(true)
    await act(async () => refuse(createAdminGrantError(ADMIN_GRANT_ERROR_CODES.newOwnerNotFound)))
    expect(field('New owner').disabled).toBe(false)
    expect(field('New owner').value).toBe('nobody@example.test')
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('No user has that id')
  })

  it('names no recipient for a held transfer a later approval may have replaced', async () => {
    await render(fakeAdmin([STANDUP], [
      transferRequest({
        id: 'request-2', workspaceId: STANDUP.id, state: 'approved', requestedAt: new Date('2026-10-21T10:00:00Z'),
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: false, completed: false },
      }),
      transferRequest({
        id: 'request-3', workspaceId: STANDUP.id, state: 'failed', requestedAt: new Date('2026-10-21T11:00:00Z'),
        transfer: { newOwner: 'bob@example.test', keepPreviousOwner: false },
      }),
    ]))

    expect(container.textContent).toContain('Last transfer not confirmed')
    expect(container.textContent).not.toContain('Waiting for alice@example.test')
  })

  it('pages a new search’s results while a page of the one before is still on its way', async () => {
    const admin = fakeAdmin()
    admin.listWorkspaces.mockResolvedValueOnce({ workspaces: [LAUNCH], nextCursor: 'old' })
    await render(admin)
    let late!: (page: { workspaces: AdminWorkspaceRecord[] }) => void
    admin.listWorkspaces.mockReturnValueOnce(new Promise((resolve) => { late = resolve }))
    await click(button('Load more'))
    admin.listWorkspaces.mockResolvedValueOnce({ workspaces: [STANDUP], nextCursor: 'new' })
    await type(field('Owner'), 'someone-else@example.test')
    await click(button('Search'))

    expect(button('Load more').disabled).toBe(false)
    // The old page changes nothing when it arrives.
    await act(async () => late({ workspaces: [LAUNCH] }))
    expect(container.textContent).not.toContain('Launch tracker')
    expect(button('Load more').disabled).toBe(false)
  })

  it('says, where it offers Approve, what approving a transfer does', async () => {
    await render(fakeAdmin([LAUNCH], [transferRequest({
      transfer: { newOwner: 'alice@example.test', keepPreviousOwner: false },
    })]))
    const waiting = card('Transfers waiting for approval')
    expect(waiting.textContent).toContain('alice@example.test becomes the owner at once')
    expect(waiting.textContent).toContain('every copy of anyone’s link stop working')
  })

  it('lists again, with the requests, on Refresh', async () => {
    const admin = await render()
    await click(button('Refresh'))
    expect(admin.listWorkspaces).toHaveBeenCalledTimes(2)
    expect(admin.listContentAccessRequests).toHaveBeenCalledTimes(2)
  })

  it('offers a pending transfer’s approval to a super admin, its new owner included', async () => {
    const admin = await render(fakeAdmin([LAUNCH], [transferRequest()]), { userId: 'alice@example.test' })
    await click(button(APPROVE))
    expect(admin.approveOwnershipTransfer).toHaveBeenCalledWith('request-1')
    expect(addToast).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Approved: Launch tracker',
      description: 'As it was approved it was held for alice@example.test: theirs once they open it and confirm their accounts, within ' +
        '24 hours. A decision under way in it holds the change up, so if it is still not theirs after that, ' +
        'they open it again. A later approval replaces this one, so see who its row in Workspaces waits for before sending the link. ' +
        `It is not in their list until then, so send them its link: ${window.location.origin}/workspace/ws-launch`,
    }))
  })

  it('offers nothing from the rows a refresh keeps until the directory answers, or if it fails', async () => {
    const admin = await render()
    let fail!: (err: Error) => void
    admin.listWorkspaces.mockReturnValue(new Promise((_, reject) => { fail = reject }))
    await click(button('Refresh'))

    // The requests have answered; the rows shown are still the last listing's.
    expect(container.textContent).toContain('Launch tracker')
    expect(checkbox('Select Launch tracker').getAttribute('aria-disabled')).toBe('true')
    expect(buttons('Transfer Launch tracker')).toEqual([])
    expect(button('Transfer ownership').disabled).toBe(true)

    await act(async () => fail(new Error('directory down')))
    expect(container.textContent).toContain('Couldn’t load the workspaces.')
    expect(button('Transfer ownership').disabled).toBe(true)
  })

  it('says, before it is asked for, which waiting transfer a new one replaces', async () => {
    await render(fakeAdmin([LAUNCH, STANDUP], [transferRequest({
      id: 'request-2', workspaceId: STANDUP.id, state: 'approved',
      transfer: { newOwner: 'alice@example.test', keepPreviousOwner: false, completed: false },
    })]))
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))

    const listed = [...document.body.querySelectorAll('[aria-label="Workspaces to transfer"] li')]
      .map((item) => item.textContent)
    expect(listed).toHaveLength(2)
    expect(listed[0]).not.toContain('replaces')
    expect(listed[1]).toContain('This replaces the transfer waiting for alice@example.test to open it.')
  })

  it('holds a workspace an approval gave away out of another transfer while it is still listed under the owner it left', async () => {
    const admin = fakeAdmin([LAUNCH], [])
    admin.listContentAccessRequests.mockResolvedValueOnce([transferRequest()])
    admin.approveOwnershipTransfer.mockResolvedValue(transferRequest({
      state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
    }))
    await render(admin)
    await click(button(APPROVE))

    // The directory still lists it under its previous owner, and no request waits on it.
    expect(admin.listWorkspaces).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Launch tracker')).toEqual([])
    expect(checkbox('Select Launch tracker').getAttribute('aria-disabled')).toBe('true')
  })

  it('names who the workspace is held for by the approval made last, not the request', async () => {
    // Asked for first, approved second: the workspace is held for whoever was approved last.
    await render(fakeAdmin([STANDUP], [
      transferRequest({
        id: 'request-2', workspaceId: STANDUP.id, state: 'approved',
        requestedAt: new Date('2026-10-21T10:00:00Z'), resolvedAt: new Date('2026-10-21T10:05:00Z'),
        transfer: { newOwner: 'bob@example.test', keepPreviousOwner: false, completed: false },
      }),
      transferRequest({
        id: 'request-3', workspaceId: STANDUP.id, state: 'approved',
        requestedAt: new Date('2026-10-21T10:01:00Z'), resolvedAt: new Date('2026-10-21T10:02:00Z'),
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: false, completed: false },
      }),
    ]))

    expect(container.textContent).toContain('Waiting for bob@example.test to open it')
    expect(container.textContent).not.toContain('Waiting for alice@example.test')
  })

  it('gives the workspace’s address with the result of a transfer held for its new owner', async () => {
    const admin = fakeAdmin([LAUNCH])
    admin.requestOwnershipTransfer.mockResolvedValue(transferRequest({
      state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: false },
    }))
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')

    expect(card('Last transfer').textContent).toContain(`${window.location.origin}/workspace/ws-launch`)
  })

  it('shows transfers still being asked for when the tab comes back, and asks for no others until they end', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP])
    let answer!: (request: AdminContentRequest) => void
    admin.requestOwnershipTransfer.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    // The admin page keeps what the tab remembers while another tab shows.
    const Page = ({ shown }: { shown: boolean }) => {
      const [outcomes, setOutcomes] = useState(NO_TRANSFER_OUTCOMES)
      return shown
        ? <AdminWorkspacesPanel admin={admin as unknown as RpcStub<AdminApi>} userId="bob@example.test" superAdmin
            outcomes={outcomes} onOutcomesChange={setOutcomes} />
        : null
    }
    await act(async () => root.render(<Page shown />))
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')
    await act(async () => root.render(<Page shown={false} />))
    admin.listWorkspaces.mockResolvedValueOnce({ workspaces: [LAUNCH, STANDUP], nextCursor: 'old' })
    await act(async () => root.render(<Page shown />))

    expect(buttons('Load more')).toHaveLength(1)
    expect(container.textContent).toContain('Asking to transfer 1 workspace.')
    expect(buttons('Transfer Standup notes')).toEqual([])
    expect(button('Transfer ownership').disabled).toBe(true)
    const listings = admin.listWorkspaces.mock.calls.length
    let first!: (page: { workspaces: AdminWorkspaceRecord[] }) => void
    admin.listWorkspaces.mockReturnValueOnce(new Promise((resolve) => { first = resolve }))

    await act(async () => answer(transferRequest({
      state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
    })))
    // The tab that came back lists again and shows what came of it. No more of the listing it
    // replaces is offered while its first page is on its way.
    expect(admin.listWorkspaces.mock.calls.length).toBe(listings + 1)
    expect(buttons('Load more')).toEqual([])
    await act(async () => first({ workspaces: [LAUNCH, STANDUP] }))
    expect(card('Last transfer').textContent).toContain('alice@example.test now owns it.')
    expect(buttons('Transfer Standup notes')).toHaveLength(1)
  })

  it('lists again in a tab that came back while a queued approval was on its way', async () => {
    const admin = fakeAdmin([LAUNCH], [transferRequest()])
    let answer!: (request: AdminContentRequest) => void
    admin.approveOwnershipTransfer.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const Page = ({ shown }: { shown: boolean }) => {
      const [outcomes, setOutcomes] = useState(NO_TRANSFER_OUTCOMES)
      return shown
        ? <AdminWorkspacesPanel admin={admin as unknown as RpcStub<AdminApi>} userId="bob@example.test" superAdmin
            outcomes={outcomes} onOutcomesChange={setOutcomes} />
        : null
    }
    await act(async () => root.render(<Page shown />))
    await click(button(APPROVE))
    await act(async () => root.render(<Page shown={false} />))
    await act(async () => root.render(<Page shown />))
    expect(container.textContent).toContain('Transfer pending')

    // The workspace answers: it is held for its new owner, which the tab now shown reads again.
    const held = transferRequest({
      state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: false },
    })
    admin.listContentAccessRequests.mockResolvedValue([held])
    await act(async () => answer(held))
    expect(container.textContent).not.toContain('Transfer pending')
    expect(container.textContent).toContain('Waiting for alice@example.test to open it')
  })

  it('copies the address of a workspace held for its new owner, to send them', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    try {
      await render(fakeAdmin([LAUNCH, STANDUP], [transferRequest({
        state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: false },
      })]))
      expect(buttons('Copy handoff link for Standup notes')).toEqual([])
      await click(button('Copy handoff link for Launch tracker'))

      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/workspace/ws-launch`)
      expect(addToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Copied the link to Launch tracker' }))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('offers no handoff link while who the workspace waits for is being read again', async () => {
    const admin = fakeAdmin([LAUNCH], [transferRequest({
      state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: false },
    })])
    await render(admin)
    expect(button('Copy handoff link for Launch tracker').disabled).toBe(false)

    // Replaced elsewhere: until the list of requests answers, the row may name the wrong person.
    let answer!: (requests: AdminContentRequest[]) => void
    admin.listContentAccessRequests.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    await click(button('Refresh'))
    expect(button('Copy handoff link for Launch tracker').disabled).toBe(true)
    expect(container.textContent).toContain('Checking who it waits for…')

    await act(async () => answer([transferRequest({
      id: 'request-2', state: 'approved', transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true, completed: false },
    })]))
    expect(button('Copy handoff link for Launch tracker').disabled).toBe(false)
    expect(container.textContent).toContain('Waiting for bob@example.test to open it')
    expect(container.textContent).not.toContain('Checking who it waits for…')
  })

  it('writes a held workspace’s address out in a field where it could not be copied', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => { throw new Error('denied') })
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    try {
      await render(fakeAdmin([LAUNCH], [transferRequest({
        state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: false },
      })]))
      expect(container.querySelector('input[aria-label="Link to Launch tracker"]')).toBeNull()
      await click(button('Copy handoff link for Launch tracker'))

      const field = container.querySelector<HTMLInputElement>('input[aria-label="Link to Launch tracker"]')
      expect(field?.value).toBe(`${window.location.origin}/workspace/ws-launch`)
      expect(field?.readOnly).toBe(true)
      expect(addToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Couldn’t copy the link' }))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('asks for none after a transfer that was to be approved as it was asked for is left pending', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP, workspace('ws-zebra', 'Zebra plan')])
    // Stored, and its approval refused, as while a deployment is under way.
    admin.requestOwnershipTransfer.mockResolvedValueOnce(transferRequest({ id: 'request-ws-launch' }))
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 3 selected'))
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(1)
    const results = card('Last transfer').textContent
    expect(results).toContain('Submitted for a super admin to approve.')
    expect(results).toContain('Not attempted: the transfer asked for before these was left waiting for approval')
  })

  it('says a server that cannot take a transfer took none, not that its reply was lost', async () => {
    const admin = fakeAdmin([LAUNCH])
    // As a backend that predates transfers answers a call it does not have.
    admin.requestOwnershipTransfer.mockRejectedValue(new TypeError('requestOwnershipTransfer is not a function'))
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('bob@example.test')

    const results = card('Last transfer').textContent
    expect(results).toContain('Not transferred: the server could not take the request')
    expect(results).not.toContain('it may have gone through')
  })

  it('names each row’s checkbox with its workspace’s id, and describes its Transfer button by it', async () => {
    const twin = workspace('ws-launch-2', LAUNCH.title)
    await render(fakeAdmin([LAUNCH, twin]))
    expect(checkbox('Select Launch tracker, ws-launch')).not.toBe(checkbox('Select Launch tracker, ws-launch-2'))
    const described = buttons('Transfer Launch tracker').map((b) => document.getElementById(b.getAttribute('aria-describedby') ?? '')?.textContent)
    expect(described).toEqual(['ws-launch', 'ws-launch-2'])
  })

  it('asks for none after one of a batch is refused as no longer listed', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP, workspace('ws-zebra', 'Zebra plan')])
    admin.requestOwnershipTransfer
      .mockResolvedValueOnce(transferRequest({
        id: 'request-ws-launch', state: 'approved', transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true, completed: true },
      }))
      .mockRejectedValueOnce(createAdminGrantError(ADMIN_GRANT_ERROR_CODES.workspaceUnlisted))
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 3 selected'))
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(2)
    expect(card('Last transfer').textContent).toContain('Not attempted: what is waiting on these workspaces, who owns them, or whether they are still listed changed')
  })

  it('asks for none after one of a batch is refused as having a request come to wait on it', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP, workspace('ws-zebra', 'Zebra plan')])
    admin.requestOwnershipTransfer
      .mockResolvedValueOnce(transferRequest({
        id: 'request-ws-launch', state: 'approved', transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true, completed: true },
      }))
      .mockRejectedValueOnce(createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestPending))
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 3 selected'))
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(2)
    expect(card('Last transfer').textContent).toContain('Not attempted: what is waiting on these workspaces, who owns them, or whether they are still listed changed')
  })

  it('offers a transferred workspace again once it has left its new owner, though the owner filter hid that', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')
    expect(container.textContent).toContain('Transferred to alice@example.test')

    // Filtered by its previous owner, the directory lists it no longer; asked for by id, it is
    // Alice's, so the guard on it goes.
    const moved = workspace(LAUNCH.id, LAUNCH.title, { owner: { id: 'alice@example.test', name: 'Alice' } })
    admin.listWorkspaces.mockImplementation(async (query) =>
      ({ workspaces: query?.query === LAUNCH.id ? [moved] : [] }))
    await click(button('Refresh'))
    expect(admin.listWorkspaces).toHaveBeenLastCalledWith({ owner: 'alice@example.test', query: LAUNCH.id, limit: 50 })

    // Another admin gives it back: it is its first owner's again, and can be transferred.
    admin.listWorkspaces.mockImplementation(async () => ({ workspaces: [LAUNCH] }))
    await click(button('Refresh'))
    expect(container.textContent).not.toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
  })

  it('follows the directory’s pages to a transferred workspace that others match before it', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')

    // Another workspace's title names this one's id, and sorts before it.
    const other = workspace('ws-a', `Copy of ${LAUNCH.id}`)
    const moved = workspace(LAUNCH.id, LAUNCH.title, { owner: { id: 'alice@example.test', name: 'Alice' } })
    admin.listWorkspaces.mockImplementation(async (query) => query?.query !== LAUNCH.id
      ? { workspaces: [] }
      : query.cursor === undefined ? { workspaces: [other], nextCursor: 'next' } : { workspaces: [moved] })
    await click(button('Refresh'))
    expect(admin.listWorkspaces).toHaveBeenLastCalledWith({ owner: 'alice@example.test', query: LAUNCH.id, cursor: 'next', limit: 50 })

    admin.listWorkspaces.mockImplementation(async () => ({ workspaces: [LAUNCH] }))
    await click(button('Refresh'))
    expect(container.textContent).not.toContain('Transferred to alice@example.test')
  })

  it('stops showing a transfer as held, and offering its link, once its new owner’s time to open it is over', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date('2026-10-21T14:00:00Z') })
    await render(fakeAdmin([LAUNCH], [transferRequest({
      id: 'request-0', state: 'approved', resolvedAt: new Date('2026-10-21T12:00:00Z'),
      transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
    })]))
    expect(container.textContent).toContain('Waiting for erin@example.test to open it by')

    // The tab is left open past the day she had, with nothing listed again.
    await act(async () => { await vi.advanceTimersByTimeAsync(23 * 3600_000) })
    expect(container.textContent).not.toContain('Waiting for erin@example.test')
  })

  it('names who an approval displaces though the workspace is in no listing shown', async () => {
    const admin = fakeAdmin([], [
      transferRequest({
        id: 'request-0', state: 'approved', requestedAt: new Date('2026-10-21T09:00:00Z'),
        transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
      }),
      transferRequest(),
    ])
    await render(admin)

    expect(card('Transfers waiting for approval').textContent)
      .toContain('It replaces the transfer waiting for erin@example.test to open it.')
  })

  it('asks for none after one of a batch is refused as having changed hands', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP, workspace('ws-zebra', 'Zebra plan')])
    admin.requestOwnershipTransfer
      .mockResolvedValueOnce(transferRequest({
        id: 'request-ws-launch', state: 'approved', transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true, completed: true },
      }))
      .mockRejectedValueOnce(createAdminGrantError(ADMIN_GRANT_ERROR_CODES.workspaceChanged))
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 3 selected'))
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(2)
    expect(card('Last transfer').textContent).toContain('Not attempted: what is waiting on these workspaces, who owns them, or whether they are still listed changed')
  })

  it('asks for none after an approval of one of a batch comes back refused by its workspace', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP, workspace('ws-zebra', 'Zebra plan')])
    admin.requestOwnershipTransfer
      .mockResolvedValueOnce(transferRequest({
        id: 'request-ws-launch', state: 'approved', transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true, completed: true },
      }))
      // Taken and approved, then refused by the workspace, which had changed hands.
      .mockResolvedValueOnce(transferRequest({
        id: 'request-ws-standup', workspaceId: STANDUP.id, state: 'failed', error: 'The workspace has changed owner.',
        transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true },
      }))
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 3 selected'))
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(2)
    const results = card('Last transfer').textContent
    expect(results).toContain('Not confirmed: The workspace has changed owner.')
    expect(results).toContain('Not attempted: the transfer asked for before these was not confirmed.')
  })

  it('says, beside Approve, who the workspace is already held for', async () => {
    await render(fakeAdmin([LAUNCH], [
      transferRequest({
        id: 'request-0', state: 'approved', requestedAt: new Date('2026-10-21T09:00:00Z'),
        transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
      }),
      transferRequest(),
    ]))

    expect(card('Transfers waiting for approval').textContent)
      .toContain('It replaces the transfer waiting for erin@example.test to open it.')
  })

  it('asks for nothing from a dialog left open once what waits on its workspaces can no longer be read', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP], [
      transferRequest(),
      transferRequest({
        id: 'request-2', workspaceId: STANDUP.id, state: 'approved',
        transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
      }),
    ])
    let answer!: (request: AdminContentRequest) => void
    admin.approveOwnershipTransfer.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    await render(admin)
    await click(button(APPROVE))
    await click(button('Transfer Standup notes'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain('This replaces the transfer waiting for erin@example.test to open it.')

    // The approval settles, and the requests cannot be read again: the warning is gone with them.
    admin.listContentAccessRequests.mockRejectedValue(new Error('requests down'))
    await act(async () => answer(transferRequest({
      state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: false },
    })))
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('can’t be asked for')
    await type(field('New owner'), 'bob@example.test')
    await type(field<HTMLTextAreaElement>('Reason'), 'Its owner moved teams')
    expect(button('Transfer').disabled).toBe(true)
    await act(async () => { dialog?.querySelector('form')?.requestSubmit() })
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
  })

  it('says, before a transfer is asked for, that automations on removed connections go', async () => {
    await render(fakeAdmin([LAUNCH]))
    await click(button('Transfer Launch tracker'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain('scheduled tasks and other automations that ran through either have to be created again')
  })

  it('warns that a transfer may be replaced where the last approval was not confirmed', async () => {
    await render(fakeAdmin([LAUNCH], [transferRequest({
      state: 'failed', error: 'The workspace gave no answer.',
      transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true },
    })]))
    await click(button('Transfer Launch tracker'))

    const dialog = document.body.querySelector('[role="dialog"]')?.textContent
    expect(dialog).toContain('This replaces any transfer still waiting for a new owner to open it')
    expect(dialog).not.toContain('erin@example.test')
  })

  it('says, before a transfer is asked for, how it changes admins’ access to the content', async () => {
    await render(fakeAdmin([LAUNCH]))
    await click(button('Transfer Launch tracker'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain('the previous owner’s account-wide grant stops covering it and the new owner’s covers it')
  })

  it('holds a workspace an approval elsewhere gave away, though its owner’s id is kept only in part', async () => {
    const longId = `${'o'.repeat(300)}@example.test`
    const kept = `${longId.slice(0, 234)}…#0123456789abcdef0123`
    const owned = workspace('ws-long', 'Long owner', { owner: { id: longId, name: 'Long' } })
    const admin = fakeAdmin([owned])
    const Page = () => {
      const [outcomes, setOutcomes] = useState(() => transferDecided(NO_TRANSFER_OUTCOMES, transferRequest({
        workspaceId: owned.id, workspaceOwner: kept, state: 'approved',
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
      })))
      return <AdminWorkspacesPanel admin={admin as unknown as RpcStub<AdminApi>} userId="bob@example.test" superAdmin
        outcomes={outcomes} onOutcomesChange={setOutcomes} />
    }
    await act(async () => root.render(<Page />))

    // The directory still lists it under the owner it left, whose id the request kept in part.
    expect(container.textContent).toContain('Transferred to alice@example.test')
    await click(button('Refresh'))
    expect(container.textContent).toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Long owner')).toEqual([])
  })

  it('says a previous owner who stays may have to confirm their accounts', async () => {
    await render(fakeAdmin([LAUNCH]))
    await click(button('Transfer Launch tracker'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
      'Owen stays as a collaborator who can edit, and may have to confirm their accounts when they next open it.')
  })

  it('asks for nothing, and shows the change, when a transfer came to wait on the workspace since the list loaded', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    // Approved in another tab meanwhile: the workspace is held for someone else.
    admin.listContentAccessRequests.mockResolvedValue([transferRequest({
      state: 'approved', transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
    })])
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    const dialog = () => document.body.querySelector('[role="dialog"]')?.textContent
    expect(dialog()).toContain('changed since this opened, so nothing was asked for')
    expect(dialog()).toContain('This replaces the transfer waiting for erin@example.test to open it.')

    // Asked again, with the replacement in view, it goes through.
    await click(button('Transfer'))
    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(1)
  })

  it('keeps focus in the tab when the results are dismissed', async () => {
    await render(fakeAdmin([LAUNCH]))
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')
    button('Dismiss').focus()
    await click(button('Dismiss'))

    expect(container.textContent).not.toContain('Last transfer')
    expect(document.activeElement?.textContent).toBe('Workspaces')
  })

  it('describes Approve with what approving does, and with the transfer it replaces', async () => {
    await render(fakeAdmin([LAUNCH], [
      transferRequest({
        id: 'request-0', state: 'approved', requestedAt: new Date('2026-10-21T09:00:00Z'),
        transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
      }),
      transferRequest(),
    ]))
    const described = (button(APPROVE).getAttribute('aria-describedby') ?? '').split(' ')
      .map((id) => document.getElementById(id)?.textContent).join(' ')
    expect(described).toContain('Approving it: alice@example.test becomes the owner')
    expect(described).toContain('It replaces the transfer waiting for erin@example.test to open it.')
  })

  it('asks for nothing from a dialog left open once a request waits on one of its workspaces', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP], [transferRequest()])
    let answer!: (request: AdminContentRequest) => void
    admin.approveOwnershipTransfer.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    await render(admin)
    await click(button(APPROVE))
    await click(button('Transfer Standup notes'))

    // The approval settles, and the list read again shows a content request waiting on Standup notes.
    admin.listContentAccessRequests.mockResolvedValue([transferRequest({
      id: 'request-9', workspaceId: STANDUP.id, workspaceTitle: STANDUP.title, transfer: undefined,
    })])
    await act(async () => answer(transferRequest({
      state: 'approved', transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
    })))
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('can no longer be transferred, so nothing can be asked for')
    await type(field('New owner'), 'bob@example.test')
    await type(field<HTMLTextAreaElement>('Reason'), 'Its owner moved teams')
    expect(button('Transfer').disabled).toBe(true)
    await act(async () => { dialog?.querySelector('form')?.requestSubmit() })
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
  })

  it('guards an approved workspace by the owner its request names, not the one an older row shows', async () => {
    // The directory's row is behind: it shows Owen, and the request moves it from Dana to Erin.
    const admin = fakeAdmin([LAUNCH], [])
    admin.listContentAccessRequests.mockResolvedValueOnce([transferRequest({
      workspaceOwner: 'dana@example.test', transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true },
    })])
    admin.approveOwnershipTransfer.mockResolvedValue(transferRequest({
      workspaceOwner: 'dana@example.test', state: 'approved',
      transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: true },
    }))
    await render(admin)
    // The directory then catches up as far as Dana, whom the approval takes it from.
    admin.listWorkspaces.mockResolvedValue({
      workspaces: [workspace(LAUNCH.id, LAUNCH.title, { owner: { id: 'dana@example.test', name: 'Dana' } })],
    })
    await click(button('Approve the transfer of Launch tracker (ws-launch) to erin@example.test'))
    await click(button('Refresh'))
    expect(container.textContent).toContain('Transferred to erin@example.test')
    expect(buttons('Transfer Launch tracker')).toEqual([])
  })

  it('sends nothing when the tab listed again while the check before a transfer was on its way', async () => {
    const heldFor = (newOwner: string) => transferRequest({
      id: `request-${newOwner}`, workspaceId: STANDUP.id, state: 'approved',
      transfer: { newOwner, keepPreviousOwner: true, completed: false },
    })
    const admin = fakeAdmin([STANDUP], [heldFor('alice@example.test')])
    await render(admin)
    await click(button('Transfer Standup notes'))
    // The check before sending is held; the tab lists again meanwhile and finds another held.
    let check!: (requests: AdminContentRequest[]) => void
    admin.listContentAccessRequests.mockReturnValueOnce(new Promise((resolve) => { check = resolve }))
    await ask('bob@example.test')
    admin.listContentAccessRequests.mockResolvedValue([heldFor('dave@example.test')])
    await click(button('Refresh'))
    await act(async () => check([heldFor('alice@example.test')]))

    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    const dialog = document.body.querySelector('[role="dialog"]')?.textContent
    expect(dialog).toContain('This replaces the transfer waiting for dave@example.test to open it.')
    expect(dialog).toContain('changed since this opened, so nothing was asked for')
  })

  it('asks for none of a batch once the directory lists one of them under another owner', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP])
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))
    // Standup notes changed hands elsewhere, which a listing made meanwhile shows.
    admin.listWorkspaces.mockResolvedValue({ workspaces: [
      LAUNCH, workspace(STANDUP.id, STANDUP.title, { owner: { id: 'erin@example.test', name: 'Erin' } }),
    ] })
    await click(button('Refresh'))

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('One of these workspaces can no longer be transferred')
    await type(field('New owner'), 'bob@example.test')
    await type(field<HTMLTextAreaElement>('Reason'), 'Its owner moved teams')
    await act(async () => { dialog?.querySelector('form')?.requestSubmit() })
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
  })

  it('asks for none of a batch once one of them is no longer among the workspaces listed', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP])
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))
    // Standup notes changed hands elsewhere, so the owner filter leaves it out of the next listing.
    admin.listWorkspaces.mockResolvedValue({ workspaces: [LAUNCH] })
    await click(button('Refresh'))

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('One of these workspaces can no longer be transferred')
    await type(field('New owner'), 'bob@example.test')
    await type(field<HTMLTextAreaElement>('Reason'), 'Its owner moved teams')
    await act(async () => { dialog?.querySelector('form')?.requestSubmit() })
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
  })

  it('keeps the way to a held transfer’s link when a later approval to replace it failed', async () => {
    await render(fakeAdmin([LAUNCH], [
      transferRequest({
        id: 'request-0', state: 'approved', resolvedAt: new Date('2026-10-21T09:00:00Z'),
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: false },
      }),
      transferRequest({
        id: 'request-1', state: 'failed', error: 'The record could not be written.',
        resolvedAt: new Date('2026-10-21T10:00:00Z'),
        transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true },
      }),
    ]))

    // Who it is held for is not certain, so nobody is named, but its link is the same either way.
    expect(container.textContent).not.toContain('Waiting for alice@example.test')
    expect(container.textContent).toContain('Last transfer not confirmed')
    // It may not be held for anyone, so the link is not called a handoff.
    expect(buttons('Copy handoff link for Launch tracker')).toEqual([])
    expect(buttons('Copy workspace link for Launch tracker')).toHaveLength(1)
    await click(button('Transfer Launch tracker'))
    const dialog = document.body.querySelector('[role="dialog"]')?.textContent
    expect(dialog).toContain('This replaces any transfer still waiting for a new owner to open it')
    expect(dialog).not.toContain('waiting for alice@example.test')
  })

  it('still transfers a workspace from a later page after the list went back to its first', async () => {
    const admin = fakeAdmin()
    // Standup notes is on the second page, and is found again by its id.
    admin.listWorkspaces.mockImplementation(async (query) =>
      query?.query === STANDUP.id || query?.cursor === 'next'
        ? { workspaces: [STANDUP] }
        : { workspaces: [LAUNCH], nextCursor: 'next' })
    await render(admin)
    await click(button('Load more'))
    await click(button('Transfer Standup notes'))
    await click(button('Refresh'))

    expect(container.textContent).not.toContain('Standup notes9003')
    expect(document.body.querySelector('[role="dialog"]')?.textContent).not.toContain('can no longer be transferred')
    await ask('bob@example.test')
    expect(admin.requestOwnershipTransfer).toHaveBeenCalledWith(
      STANDUP.id, 'bob@example.test', true, 'Its owner moved teams', OWNER.id)
  })

  it('tries the check before a transfer again from the dialog, keeping what is written in it', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    admin.listContentAccessRequests.mockRejectedValueOnce(new Error('requests down'))
    await ask('alice@example.test')
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    expect(button('Transfer').disabled).toBe(true)

    await click(button('Try again'))
    expect(field('New owner').value).toBe('alice@example.test')
    expect(field<HTMLTextAreaElement>('Reason').value).toBe('Its owner moved teams')
    await click(button('Transfer'))
    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(1)
  })

  it('offers to look a later-page workspace up again when that failed, and does not call it gone', async () => {
    const admin = fakeAdmin()
    let lookups = 0
    admin.listWorkspaces.mockImplementation(async (query) => {
      if (query?.query === STANDUP.id && lookups++ === 0) throw new Error('directory down')
      return query?.query === STANDUP.id || query?.cursor === 'next' ? { workspaces: [STANDUP] } : { workspaces: [LAUNCH], nextCursor: 'next' }
    })
    await render(admin)
    await click(button('Load more'))
    await click(button('Transfer Standup notes'))
    await click(button('Refresh'))

    const dialog = () => document.body.querySelector('[role="dialog"]')?.textContent
    expect(dialog()).not.toContain('can no longer be transferred')
    expect(button('Transfer').disabled).toBe(true)
    await click(button('Try again'))
    expect(button('Transfer').disabled).toBe(false)
  })

  it('sends none of a batch once the check before it finds one of them transferred elsewhere', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP])
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))
    // Completed elsewhere, which the directory does not list yet.
    admin.listContentAccessRequests.mockResolvedValue([transferRequest({
      id: 'request-2', workspaceId: STANDUP.id, state: 'approved',
      transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: true },
    })])
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain('One of these workspaces can no longer be transferred')
  })

  it('asks for nothing over a new connection until it has said whether the admin is a super admin', async () => {
    // Not a super admin when the page last read it, and promoted by the time it reconnects.
    await render(fakeAdmin([LAUNCH]), { superAdmin: false })
    await click(button('Transfer Launch tracker'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Nothing changes until a super admin approves it.')

    let answer!: (view: { superAdmin: boolean }) => void
    const reconnected = { ...fakeAdmin([LAUNCH]), getSettings: vi.fn<() => Promise<{ superAdmin: boolean }>>(() => new Promise((resolve) => { answer = resolve })) }
    await act(async () => {
      root.render(<Held admin={reconnected as unknown as RpcStub<AdminApi>} userId="bob@example.test" superAdmin={false} />)
    })
    // The lists have answered over it, and the role has not: nothing can be asked for yet.
    expect(reconnected.listContentAccessRequests).toHaveBeenCalled()
    expect(button('Request transfer').disabled).toBe(true)

    await act(async () => answer({ superAdmin: true }))
    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain('You are a super admin, so this is approved as you ask for it.')
    expect(button('Transfer').disabled).toBe(false)
  })

  it('sends none of a batch once a workspace held for its new owner has become theirs', async () => {
    const held = transferRequest({
      id: 'request-2', workspaceId: STANDUP.id, state: 'approved',
      transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: false },
    })
    const admin = fakeAdmin([LAUNCH, STANDUP], [held])
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))
    // Erin opens it and takes it, which no request says: only the directory, asked by id, does.
    admin.listWorkspaces.mockImplementation(async (query) => query?.query === STANDUP.id
      ? { workspaces: [workspace(STANDUP.id, STANDUP.title, { owner: { id: 'erin@example.test', name: 'Erin' } })] }
      : { workspaces: [LAUNCH, STANDUP] })
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain('One of these workspaces can no longer be transferred')
  })

  it('offers a workspace again once a later transfer has given it back to the owner listed', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')
    expect(container.textContent).toContain('Transferred to alice@example.test')

    // Given back elsewhere before this tab lists again: the directory, which still says its
    // first owner, is right, and the latest transfer carried out says so too.
    admin.listContentAccessRequests.mockResolvedValue([
      transferRequest({
        id: 'request-ws-launch', state: 'approved', resolvedAt: new Date('2026-10-21T12:00:00Z'),
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
      }),
      transferRequest({
        id: 'request-back', state: 'approved', workspaceOwner: 'alice@example.test', resolvedAt: new Date('2026-10-21T13:00:00Z'),
        transfer: { newOwner: OWNER.id, keepPreviousOwner: true, completed: true },
      }),
    ])
    await click(button('Refresh'))
    expect(container.textContent).not.toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
  })

  it('offers a workspace again once the owner listed has taken it back through a held transfer', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')
    expect(container.textContent).toContain('Transferred to alice@example.test')

    // Approved back elsewhere and held for its first owner, who has opened it since: the request
    // stays held, so the directory, read by id after that approval, is what says it is theirs.
    admin.listContentAccessRequests.mockResolvedValue([
      transferRequest({
        id: 'request-ws-launch', state: 'approved', resolvedAt: new Date('2026-10-21T12:00:00Z'),
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
      }),
      transferRequest({
        id: 'request-back', state: 'approved', workspaceOwner: 'alice@example.test', resolvedAt: new Date('2026-10-21T13:00:00Z'),
        transfer: { newOwner: OWNER.id, keepPreviousOwner: true, completed: false },
      }),
    ])
    await click(button('Refresh'))
    expect(admin.listWorkspaces).toHaveBeenLastCalledWith({ owner: OWNER.id, query: LAUNCH.id, limit: 50 })
    expect(container.textContent).not.toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
  })

  it('lists a workspace under the owner the directory has by id where a transfer back to the owner listed is only held', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')

    // The listing still says its first owner, who a transfer back is held for and has not
    // opened it: asked for by id, it is Alice's.
    const held = transferRequest({
      id: 'request-back', state: 'approved', workspaceOwner: 'alice@example.test', resolvedAt: new Date('2026-10-21T13:00:00Z'),
      transfer: { newOwner: OWNER.id, keepPreviousOwner: true, completed: false },
    })
    admin.listContentAccessRequests.mockResolvedValue([held])
    const moved = workspace(LAUNCH.id, LAUNCH.title, { owner: { id: 'alice@example.test', name: 'Alice' } })
    admin.listWorkspaces.mockImplementation(async (query) =>
      ({ workspaces: query?.query !== LAUNCH.id ? [LAUNCH] : query.owner === undefined ? [moved] : [] }))
    await click(button('Refresh'))

    const row = container.querySelector(`[data-workspace-id="${LAUNCH.id}"]`) ?? container
    expect(row.textContent).toContain('Alice')
    expect(container.textContent).not.toContain('Transferred to alice@example.test')
  })

  it('offers a workspace again once a transfer back to the owner listed went through with its reply lost', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    await ask('alice@example.test')
    expect(container.textContent).toContain('Transferred to alice@example.test')

    // Given back elsewhere, with no answer from the workspace: the request reads as failed, so
    // the directory, read by id after it, is what says the workspace is its first owner's again.
    admin.listContentAccessRequests.mockResolvedValue([
      transferRequest({
        id: 'request-ws-launch', state: 'approved', resolvedAt: new Date('2026-10-21T12:00:00Z'),
        transfer: { newOwner: 'alice@example.test', keepPreviousOwner: true, completed: true },
      }),
      transferRequest({
        id: 'request-back', state: 'failed', workspaceOwner: 'alice@example.test', resolvedAt: new Date('2026-10-21T13:00:00Z'),
        transfer: { newOwner: OWNER.id, keepPreviousOwner: true },
      }),
    ])
    await click(button('Refresh'))
    expect(admin.listWorkspaces).toHaveBeenLastCalledWith({ owner: OWNER.id, query: LAUNCH.id, limit: 50 })
    expect(container.textContent).not.toContain('Transferred to alice@example.test')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
  })

  it('sends none of a batch once one of them is gone from the directory, with no request to say so', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP])
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))
    // Its owner deleted Standup notes meanwhile: only asking for it by id shows that.
    admin.listWorkspaces.mockImplementation(async (query) =>
      ({ workspaces: query?.query === STANDUP.id ? [] : [LAUNCH, STANDUP] }))
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain('One of these workspaces can no longer be transferred')
    // Behind the dialog the list has it no longer, to be chosen from again.
    expect(buttons('Transfer Standup notes')).toEqual([])
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
  })

  it('says so when whether the admin is a super admin cannot be read, and offers transfers on a retry', async () => {
    const admin = fakeAdmin([LAUNCH])
    admin.getSettings.mockRejectedValueOnce(new Error('unreachable'))
    await act(async () => {
      root.render(<Held admin={admin as unknown as RpcStub<AdminApi>} userId="bob@example.test" superAdmin />)
    })
    expect(container.textContent).toContain('Couldn’t check whether you are a super admin')
    expect(buttons('Transfer Launch tracker')).toEqual([])
    expect(button('Transfer ownership').disabled).toBe(true)

    await click(button('Try again'))
    expect(container.textContent).not.toContain('Couldn’t check whether you are a super admin')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
    expect(button('Transfer ownership').disabled).toBe(false)
  })

  it('says so when who owns the workspaces cannot be checked as it is asked for, and checks again on asking again', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    admin.listWorkspaces.mockRejectedValueOnce(new Error('unreachable'))
    await ask('alice@example.test')

    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('Couldn’t check who owns these workspaces now')
    expect(dialog?.textContent).not.toContain('What is waiting on these workspaces changed')
    // What was written is kept, and asked for as it stands.
    await click(button('Transfer'))
    expect(admin.requestOwnershipTransfer).toHaveBeenCalledExactlyOnceWith(LAUNCH.id, 'alice@example.test', true, 'Its owner moved teams', OWNER.id)
  })

  it('sends nothing where an approval replaced who a workspace is held for while its owner was checked', async () => {
    const heldFor = (newOwner: string) => transferRequest({
      id: `held-${newOwner}`, state: 'approved', transfer: { newOwner, keepPreviousOwner: true, completed: false },
    })
    const admin = fakeAdmin([LAUNCH], [heldFor('alice@example.test')])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    // Approved elsewhere as the directory is asked who owns it, which it answers as before.
    admin.listWorkspaces.mockImplementation(async () => {
      admin.listContentAccessRequests.mockResolvedValue([heldFor('dave@example.test')])
      return { workspaces: [LAUNCH] }
    })
    await ask('bob@example.test')

    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('What is waiting on these workspaces changed')
    expect(dialog?.textContent).toContain('dave@example.test')
  })

  it('asks for none after the first once who a later workspace is held for changed while the first was asked for', async () => {
    const heldFor = (newOwner: string) => transferRequest({
      id: `held-${newOwner}`, workspaceId: STANDUP.id, state: 'approved',
      transfer: { newOwner, keepPreviousOwner: true, completed: false },
    })
    const admin = fakeAdmin([LAUNCH, STANDUP], [heldFor('alice@example.test')])
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))
    // Approved elsewhere while the first is asked for: Standup notes is held for Dave now.
    let answer!: (request: AdminContentRequest) => void
    admin.requestOwnershipTransfer.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    await ask('bob@example.test')
    admin.listContentAccessRequests.mockResolvedValue([heldFor('dave@example.test')])
    await act(async () => answer(transferRequest({
      id: 'request-ws-launch', state: 'approved', transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true, completed: true },
    })))

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(1)
    expect(card('Last transfer').textContent).toContain('Not attempted: what is waiting on these workspaces, who owns them, or whether they are still listed changed')
  })

  it('asks for none after the first once a later workspace changed hands while the first was asked for', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP])
    await render(admin)
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))
    let answer!: (request: AdminContentRequest) => void
    admin.requestOwnershipTransfer.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    await ask('bob@example.test')
    // Carried out elsewhere while the first is asked for: Standup notes is Erin's, with nothing waiting on it.
    admin.listContentAccessRequests.mockResolvedValue([transferRequest({
      id: 'request-elsewhere', workspaceId: STANDUP.id, state: 'approved', resolvedAt: new Date(),
      transfer: { newOwner: 'erin@example.test', keepPreviousOwner: true, completed: true },
    })])
    await act(async () => answer(transferRequest({
      id: 'request-ws-launch', state: 'approved', transfer: { newOwner: 'bob@example.test', keepPreviousOwner: true, completed: true },
    })))

    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(1)
    expect(card('Last transfer').textContent).toContain('Not attempted: what is waiting on these workspaces, who owns them, or whether they are still listed changed')
  })

  it('keeps a workspace found under another owner in a search its id still answers', async () => {
    const admin = fakeAdmin([LAUNCH])
    await render(admin)
    await type(field('Search'), LAUNCH.id)
    await click(button('Search'))
    await click(button('Transfer Launch tracker'))
    const moved = workspace(LAUNCH.id, LAUNCH.title, { owner: { id: 'erin@example.test', name: 'Erin' } })
    admin.listWorkspaces.mockImplementation(async (query) => ({ workspaces: query?.owner === undefined ? [moved] : [] }))
    await ask('bob@example.test')
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()

    await click(button('Cancel'))
    expect(container.textContent).toContain('Erin')
    expect(buttons('Transfer Launch tracker')).toHaveLength(1)
  })

  it('sends nothing the first time where a listing read under the open dialog changed who a transfer displaces', async () => {
    const heldFor = (newOwner: string) => transferRequest({
      id: `held-${newOwner}`, state: 'approved', resolvedAt: new Date('2026-10-21T12:00:00Z'),
      transfer: { newOwner, keepPreviousOwner: true, completed: false },
    })
    const admin = fakeAdmin([LAUNCH], [heldFor('alice@example.test')])
    await render(admin)
    await click(button('Transfer Launch tracker'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('alice@example.test')

    // Read again behind the dialog, as a decision settling does: it is held for Dave now.
    admin.listContentAccessRequests.mockResolvedValue([heldFor('dave@example.test')])
    await click(button('Refresh'))
    await ask('bob@example.test')
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('What is waiting on these workspaces changed')
    expect(dialog?.textContent).toContain('dave@example.test')

    // Asked again, having been told, it goes.
    await click(button('Transfer'))
    expect(admin.requestOwnershipTransfer).toHaveBeenCalledTimes(1)
  })

  it('leaves a workspace found under another owner out of a list narrowed to the owner it left', async () => {
    const admin = fakeAdmin([LAUNCH, STANDUP])
    await render(admin)
    await type(field('Owner'), OWNER.id)
    await click(button('Search'))
    await click(checkbox('Select every workspace shown'))
    await click(button('Transfer 2 selected'))
    const moved = workspace(STANDUP.id, STANDUP.title, { owner: { id: 'erin@example.test', name: 'Erin' } })
    admin.listWorkspaces.mockImplementation(async (query) => query?.query !== STANDUP.id
      ? { workspaces: [LAUNCH, STANDUP] }
      : { workspaces: query.owner === undefined ? [moved] : [] })
    await ask('bob@example.test')
    expect(admin.requestOwnershipTransfer).not.toHaveBeenCalled()

    await click(button('Cancel'))
    expect(container.textContent).not.toContain('Standup notes')
    // Only the one still its owner's is selected, and is all there is to select.
    expect(button('Transfer 1 selected')).toBeDefined()
    await click(checkbox('Select every workspace shown'))
    await click(checkbox('Select every workspace shown'))
    expect(button('Transfer 1 selected')).toBeDefined()
  })

  it('asks the capability whether the admin is a super admin as the tab opens, whatever the page last read', async () => {
    // The page's reading says not; the connection the tab opens on says they are.
    const admin = fakeAdmin([LAUNCH])
    let answer!: (view: { superAdmin: boolean }) => void
    admin.getSettings.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    await act(async () => {
      root.render(<Held admin={admin as unknown as RpcStub<AdminApi>} userId="bob@example.test" superAdmin={false} />)
    })
    // Nothing can be asked for until it has answered.
    expect(buttons('Transfer Launch tracker')).toEqual([])

    await act(async () => answer({ superAdmin: true }))
    await click(button('Transfer Launch tracker'))
    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain('You are a super admin, so this is approved as you ask for it.')
  })

  it('lets any admin deny a pending transfer', async () => {
    const admin = await render(
      fakeAdmin([LAUNCH], [transferRequest()]), { userId: 'dave@example.test', superAdmin: false })
    expect(buttons(APPROVE)).toEqual([])
    await click(button(DENY))
    expect(admin.denyOwnershipTransfer).toHaveBeenCalledWith('request-1')
  })
})
