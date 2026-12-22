/* eslint-disable react/react-in-jsx-scope */
// A workspace as an admin looks into it, in Chromium: what its grants let them do, which
// depends on the level the deployment is at, what a request approved at once changes, how a
// refusal names a connection, and how a chat pages back.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {
  AdminAccessGrant, AdminContentRequest, AdminGatekeeperInfo, AdminObserver, AdminSettingsView, AdminWorkspaceAccess, AdminWorkspaceDescription,
  AiChatHistoryPage, AiChatMessage, AiChatMetadata,
} from '@gadgets/workshop-shared/api'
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
const TOMAS = { type: 'user', id: 'tomas@example.test', name: 'Tomás Rivera' } as const

// The deployment's settings at a level, as a backend with the audit log sends them, for a
// super admin or not where it says which.
const settingsAt = (effective: AdminWorkspaceAccess, superAdmin?: boolean) => ({
  adminWorkspaceAccess: { effective, chosen: effective, max: 'content' }, adminAuditRetentionDays: { effective: 365, chosen: 365, min: 90 },
  adminWorkspaceWrites: false, resourceVendors: [{ vendorId: 'google', displayName: 'Google' }], ...(superAdmin !== undefined && { superAdmin }),
}) as unknown as AdminSettingsView

const grant = (id: string, source: AdminAccessGrant['source'], hoursLeft: number): AdminAccessGrant => ({
  id, level: 'content', source, scope: 'workspace', grantedBy: { id: source === 'owner' ? RITA.id : 'ada', name: source === 'owner' ? RITA.name : 'Ada' },
  grantedAt: new Date(Date.now() - HOUR), expiresAt: new Date(Date.now() + hoursLeft * HOUR),
})

const said = (sequence: number, message: string) => ({ chatId: 4, sequence, timestamp: new Date(), author: RITA, type: 'message', message }) as AiChatMessage

// A deployment with one workspace, whose view answers what the page asks of it. What each test
// changes of it is given, and the rest is as a workspace with nothing shared and no grant.
const fakeAdmin = ({ grants = [], observers = [], connections = async () => [], getChat = async () => ({ messages: [] }), approves }: {
  grants?: AdminAccessGrant[]
  observers?: AdminObserver[]
  connections?: () => Promise<AdminGatekeeperInfo[]>
  getChat?: (chatId: number, beforeSequence?: number) => Promise<AiChatHistoryPage>
  /** The grant a request for content is approved with as it is made, as a super admin's own is. */
  approves?: AdminAccessGrant
} = {}) => {
  let listed = grants
  const endWorkspaceGrant = vi.fn<(workspaceId: string, grantId: string, reason: string) => Promise<void>>(async (_workspaceId, grantId) => {
    listed = listed.filter(({ id }) => id !== grantId)
  })
  const read = vi.fn<(chatId: number, beforeSequence?: number) => Promise<AiChatHistoryPage>>(getChat)
  const view = {
    describe: async () => ({
      id: 'ws-1', title: 'Quarterly numbers', totalCost: 0, containsRestrictedData: false, ownerInvitesOnly: false, owner: RITA,
      collaborators: [{ profile: TOMAS, access: { role: 'build' }, addedBy: [] }], access: 'metadata', workpieces: [], grants: listed,
      expiresAt: new Date(Date.now() + HOUR),
    }) as unknown as AdminWorkspaceDescription,
    getDiagnostics: () => new Promise<never>(() => {}),
    listChats: async () => [{ id: 4, title: 'Chart from the Q3 sheet', started: new Date(), lastActive: new Date(), mode: 'review' }] as unknown as AiChatMetadata[],
    listGatekeepers: connections,
    listObservers: async () => observers,
    getChat: read,
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  }
  const admin = {
    inspectWorkspace: () => view,
    endWorkspaceGrant,
    requestContentAccess: async (workspaceId: string, reason: string): Promise<AdminContentRequest> => {
      if (approves) listed = [...listed, approves]
      return {
        id: 'req-1', workspaceId, workspaceTitle: 'Quarterly numbers', workspaceOwner: RITA.id, reason, requestedBy: 'ada', via: 'api',
        requestedAt: new Date(), expiresAt: new Date(Date.now() + 24 * HOUR), state: approves ? 'approved' : 'pending',
        ...(approves && { resolvedBy: 'ada', resolvedAt: new Date() }),
      }
    },
  } as unknown as AdminCapability
  return { admin, endWorkspaceGrant, getChat: read }
}

// Shown at Content unless another level's settings are given, or none (null), as before they are read.
const show = async (admin: AdminCapability, settings: AdminSettingsView | null = settingsAt('content')) => {
  await act(async () => root.render(
    <WorkspaceInspection admin={admin} workspaceId="ws-1" reason="Feedback report r-1" settings={settings ?? undefined} onOpen={() => {}} />,
  ))
  await vi.waitFor(() => expect(container.textContent).toContain('What admins can see'))
}

// Dialogs are drawn outside the page, so what is clicked is looked for in the whole document.
const named = (role: 'button' | 'tab', name: string) =>
  [...document.querySelectorAll<HTMLElement>(role === 'tab' ? '[role="tab"]' : 'button')].find((element) => element.textContent?.trim() === name)
const click = async (role: 'button' | 'tab', name: string) => {
  await vi.waitFor(() => expect(named(role, name)).toBeDefined())
  await act(async () => named(role, name)!.click())
}

it('ends the grant the admins approved while one from the workspace’s side outlasts it', async () => {
  const { admin, endWorkspaceGrant } = fakeAdmin({ grants: [grant('owner-1', 'owner', 40), grant('admins-1', 'admins', 5)] })
  await show(admin)
  // The longer one heads the row, and theirs is still theirs to end.
  await vi.waitFor(() => expect(container.textContent).toContain('Given by Rita Reporter'))
  expect(container.textContent).toContain('Admins also approved a grant of their own')

  await click('button', 'End admins’ grant')
  await vi.waitFor(() => expect(document.body.textContent).toContain('Admins can still read its content until'))
  await click('button', 'End grant')
  await vi.waitFor(() => expect(endWorkspaceGrant).toHaveBeenCalledWith('ws-1', 'admins-1', 'Feedback report r-1'))
  // Read again, it lists the owner's alone, which is not theirs to end.
  await vi.waitFor(() => expect(container.textContent).not.toContain('Admins also approved a grant of their own'))
  expect(named('button', 'End admins’ grant')).toBeUndefined()
  expect(named('button', 'End now')).toBeUndefined()
})

it('offers to end the admins’ grant as the only one, in the words for stopping every read', async () => {
  const { admin } = fakeAdmin({ grants: [grant('admins-1', 'admins', 5)] })
  await show(admin)
  await click('button', 'End now')
  await vi.waitFor(() => expect(document.body.textContent).toContain('The grant ends now, for every admin.'))
})

it('says a live grant lets admins read content while the deployment is at Content', async () => {
  await show(fakeAdmin({ grants: [grant('owner-1', 'owner', 40)] }).admin)
  expect(container.textContent).toContain('Content until')
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(container.textContent).toContain('A grant lets admins read them until'))
  expect(named('button', 'Read')).toBeDefined()
})

it('does not say a grant on record makes content readable while the deployment is below Content', async () => {
  await show(fakeAdmin({ grants: [grant('owner-1', 'owner', 40)] }).admin, settingsAt('metadata'))
  // The grant is said, with why it lets nobody read.
  expect(container.textContent).toContain('Given by Rita Reporter, until')
  expect(container.textContent).toContain('reading a workspace’s content is turned off on this deployment')
  expect(container.textContent).not.toContain('Content until')

  await click('tab', 'Chats')
  await vi.waitFor(() => expect(container.textContent).toContain('Messages, files and attachments are withheld.'))
  expect(container.textContent).not.toContain('A grant lets admins read them')
  // No chat is offered to read, and nothing can be asked for either, below Content.
  expect(named('button', 'Read')).toBeUndefined()
  expect(named('button', 'Ask to read content')).toBeUndefined()
})

it('says the grant without saying what it lets admins do until the level is known', async () => {
  await show(fakeAdmin({ grants: [grant('owner-1', 'owner', 40)] }).admin, null)
  expect(container.textContent).toContain('Given by Rita Reporter, until')
  expect(container.textContent).not.toContain('Content until')
  expect(container.textContent).not.toContain('turned off')
})

it('tells a super admin that asking gives every admin access at once, and anyone else that a super admin decides', async () => {
  await show(fakeAdmin().admin, settingsAt('content', true))
  await click('tab', 'Chats')
  await click('button', 'Let admins read content')
  expect(named('button', 'Ask to read content')).toBeUndefined()
  await vi.waitFor(() => expect(document.body.textContent).toContain('this is approved as you ask'))
  expect(named('button', 'Let admins read')).toBeDefined()
  expect(document.body.textContent).not.toContain('A super admin decides')
})

it('asks, for an admin who is not a super admin', async () => {
  await show(fakeAdmin().admin, settingsAt('content', false))
  await click('tab', 'Chats')
  await click('button', 'Ask to read content')
  await vi.waitFor(() => expect(document.body.textContent).toContain('A super admin decides.'))
  expect(named('button', 'Ask')).toBeDefined()
})

it('lets a chat be read as soon as a super admin’s request for content is approved as it is made', async () => {
  const { admin } = fakeAdmin({ approves: grant('admins-1', 'admins', 24) })
  await show(admin, settingsAt('content', true))
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(container.textContent).toContain('Chart from the Q3 sheet'))
  expect(named('button', 'Read')).toBeUndefined()

  await click('button', 'Let admins read content')
  await click('button', 'Let admins read')
  // The grant it gave is read without the workspace being opened again.
  await vi.waitFor(() => expect(named('button', 'Read')).toBeDefined())
  expect(container.textContent).toContain('A grant lets admins read them until')
})

it('leaves a request that waits for a decision with nothing to read', async () => {
  const { admin } = fakeAdmin()
  await show(admin)
  await click('tab', 'Chats')
  await click('button', 'Ask to read content')
  await click('button', 'Ask')
  await vi.waitFor(() => expect(container.textContent).toContain('Your request is waiting for a decision.'))
  expect(named('button', 'Read')).toBeUndefined()
})

it('names a refusing connection by its service and id until the connections are read, and reads them again when asked', async () => {
  let fails = true
  const { admin } = fakeAdmin({
    observers: [{ profile: TOMAS, accountChoices: [], lastRefusal: { at: new Date(), connections: [{ gatekeeperId: 4, vendorId: 'google', cause: 'requirements_denied' }] } }],
    connections: async () => {
      if (fails) throw new Error('The workspace did not answer.')
      return [{ id: 4, vendorId: 'google', resourceTitle: 'RCA drafts' }] as unknown as AdminGatekeeperInfo[]
    },
  })
  await show(admin)
  await click('tab', 'Sharing')
  await vi.waitFor(() => expect(container.textContent).toContain('Google (connection 4): their account can’t reach something this workspace read through it.'))
  // A connection whose name could not be read is not said to be gone.
  expect(container.textContent).not.toContain('since removed')
  expect(container.textContent).toContain('Couldn’t read what its connections are called')

  fails = false
  await click('button', 'Try again')
  await vi.waitFor(() => expect(container.textContent).toContain('Google (RCA drafts): their account can’t reach'))
  expect(container.textContent).not.toContain('Couldn’t read what its connections are called')
})

it('pages a chat back from where its context was compacted', async () => {
  const { admin, getChat } = fakeAdmin({
    grants: [grant('owner-1', 'owner', 40)],
    getChat: async (_chatId, beforeSequence) => beforeSequence === undefined
      ? { messages: [said(3, 'Can it follow the data wherever it starts?')], compacted: { to: 3, summary: 'Rita connected the Q3 sheet.' } }
      : { messages: [said(1, 'Connect the Q3 numbers sheet.')] },
  })
  await show(admin)
  await click('tab', 'Chats')
  await click('button', 'Read')
  await vi.waitFor(() => expect(container.textContent).toContain('Can it follow the data wherever it starts?'))
  expect(container.textContent).not.toContain('Connect the Q3 numbers sheet.')

  await click('button', 'Earlier messages')
  await vi.waitFor(() => expect(container.textContent).toContain('Connect the Q3 numbers sheet.'))
  expect(getChat).toHaveBeenLastCalledWith(4, 3)
  // The page before reaches the chat's start, so there is no way further back.
  expect(named('button', 'Earlier messages')).toBeUndefined()
})
