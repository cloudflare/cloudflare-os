/* eslint-disable react/react-in-jsx-scope */
// A workspace as an admin looks into it, in Chromium: what its grants let them do, which
// depends on the level the deployment is at, what a request approved at once changes, how a
// refusal names a connection, and how a chat pages back.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  ADMIN_ACCESS_ERROR_CODES, createAdminAccessError,
  type AdminAccessGrant, type AdminContentRequest, type AdminGatekeeperInfo, type AdminObserver, type AdminSettingsView, type AdminWorkspaceAccess,
  type AdminWorkspaceDescription, type AiChatHistoryPage, type AiChatMessage, type AiChatMetadata,
} from '@gadgets/workshop-shared/api'
import type { AdminCapability } from '../AdminContext'
import type { InspectionReport } from './inspectTarget'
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
  vi.clearAllMocks()
})

const HOUR = 3_600_000
const RITA = { type: 'user', id: 'rita@example.test', name: 'Rita Reporter' } as const
const TOMAS = { type: 'user', id: 'tomas@example.test', name: 'Tomás Rivera' } as const

// The deployment's settings at a level, as a backend with the audit log sends them, for a
// super admin or not where it says which.
const settingsAt = (effective: AdminWorkspaceAccess, superAdmin?: boolean, adminWorkspaceWrites = false) => ({
  adminWorkspaceAccess: { effective, chosen: effective, max: 'content' }, adminAuditRetentionDays: { effective: 365, chosen: 365, min: 90 },
  adminWorkspaceWrites, resourceVendors: [{ vendorId: 'google', displayName: 'Google' }], ...(superAdmin !== undefined && { superAdmin }),
}) as unknown as AdminSettingsView

const grant = (id: string, source: AdminAccessGrant['source'], hoursLeft: number): AdminAccessGrant => ({
  id, level: 'content', source, scope: 'workspace', grantedBy: { id: source === 'owner' ? RITA.id : 'ada', name: source === 'owner' ? RITA.name : 'Ada' },
  grantedAt: new Date(Date.now() - HOUR), expiresAt: new Date(Date.now() + hoursLeft * HOUR),
})

const said = (sequence: number, message: string) => ({ chatId: 4, sequence, timestamp: new Date(), author: RITA, type: 'message', message }) as AiChatMessage

// A deployment with one workspace, whose view answers what the page asks of it. What each test
// changes of it is given, and the rest is as a workspace with nothing shared and no grant.
const chatOf = (id: number, title: string, more: Partial<AiChatMetadata> = {}) =>
  ({ id, title, started: new Date(), lastActive: new Date(), mode: 'review', ...more }) as unknown as AiChatMetadata

const fakeAdmin = ({ grants = [], observers = async () => [], connections = async () => [], chats = async () => [chatOf(4, 'Chart from the Q3 sheet')], getChat = async () => ({ messages: [] }), approves, contentBreaks, refuses }: {
  grants?: AdminAccessGrant[]
  /** Why a view opened for content breaks as it opens, while it says there is a reason. */
  contentBreaks?: () => Error | undefined
  /** Why the view of how it is set up is refused as it opens, as where inspection is off. */
  refuses?: Error
  observers?: () => Promise<AdminObserver[]>
  chats?: () => Promise<AiChatMetadata[]>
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
    listChats: chats,
    listGatekeepers: connections,
    listObservers: observers,
    getChat: read,
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  }
  // A view of its own for each open, as the deployment gives one.
  const inspectWorkspace = vi.fn<(id: string, reason: string, options?: { access?: string; forFeedbackReport?: string }) => object>((_id, _reason, options) => {
    const broken = options?.access === 'content' ? contentBreaks?.() : refuses
    return { ...view, ...(broken && { onRpcBroken: (told: (error: unknown) => void) => told(broken) }) }
  })
  const writeWorkspace = vi.fn<(id: string, action: string, args: object, reason: string) => Promise<void>>(async () => {})
  const admin = {
    inspectWorkspace,
    writeWorkspace,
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
  return {
    admin, endWorkspaceGrant, getChat: read, inspectWorkspace, writeWorkspace,
    /** What the workspace lists from now on, as when a grant is given or ended elsewhere. */
    lists: (next: AdminAccessGrant[]) => { listed = next },
  }
}

// Shown at Content unless another level's settings are given, or none (null), as before they are read.
// Told when the page finds the settings it was given are no longer how the deployment is.
const settingsStale = vi.fn<() => void>()
// Told when the page asks for the report it was opened from to be read again.
const refreshReport = vi.fn<() => void>()
const render = (admin: AdminCapability, settings: AdminSettingsView | null, report?: InspectionReport) => act(async () => root.render(
  <WorkspaceInspection admin={admin} workspaceId="ws-1" reason="Feedback report r-1" settings={settings ?? undefined} report={report}
    onSettingsStale={settingsStale} onRefreshReport={refreshReport} onOpen={() => {}} />,
))
const show = async (admin: AdminCapability, settings: AdminSettingsView | null = settingsAt('content'), report?: InspectionReport) => {
  await render(admin, settings, report)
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

it('says ending the admins’ grant leaves the owner’s to read under, though theirs is the one that lasts longer', async () => {
  const { admin } = fakeAdmin({ grants: [grant('owner-1', 'owner', 5), grant('admins-1', 'admins', 40)] })
  await show(admin)
  await click('button', 'End admins’ grant')
  await vi.waitFor(() => expect(document.body.textContent).toContain('The grant the admins approved ends now, for every admin.'))
  expect(document.body.textContent).toContain('Admins can still read its content until')
  expect(document.body.textContent).not.toContain('Stop admins reading')
})

it('ends the admins’ grant as theirs where no other is known, without saying every read stops', async () => {
  const { admin } = fakeAdmin({ grants: [grant('admins-1', 'admins', 5)] })
  await show(admin)
  await click('button', 'End admins’ grant')
  await vi.waitFor(() => expect(document.body.textContent).toContain('The grant the admins approved ends now, for every admin.'))
  expect(document.body.textContent).not.toContain('can still read')
  expect(document.body.textContent).not.toContain('Stop admins reading')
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
  // Nor is a chat offered to read before it is known that one can be.
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(container.textContent).toContain('Chart from the Q3 sheet'))
  expect(named('button', 'Read')).toBeUndefined()
  expect(container.textContent).not.toContain('A grant lets admins read them')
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
    observers: async () => [{ profile: TOMAS, accountChoices: [], lastRefusal: { at: new Date(), connections: [{ gatekeeperId: 4, vendorId: 'google', cause: 'requirements_denied' }] } }],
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

it('leaves the chat being read as it is when an earlier page of the one read before fails', async () => {
  // The first chat's earlier page fails only once the test says so.
  let fail!: (error: Error) => void
  const { admin } = fakeAdmin({
    grants: [grant('owner-1', 'owner', 40)],
    chats: async () => [chatOf(4, 'Chart from the Q3 sheet'), chatOf(5, 'Weekly summary')],
    getChat: (chatId, beforeSequence) => chatId === 5
      ? Promise.resolve({ messages: [said(1, 'Summarize the week.')] })
      : beforeSequence === undefined
        ? Promise.resolve({ messages: [said(3, 'Can it follow the data wherever it starts?')], compacted: { to: 3, summary: 'Rita connected the Q3 sheet.' } })
        : new Promise((_resolve, reject) => { fail = reject }),
  })
  await show(admin)
  await click('tab', 'Chats')
  const read = (index: number) => [...container.querySelectorAll('button')].filter((button) => ['Read', 'Reading'].includes(button.textContent?.trim() ?? ''))[index]
  await vi.waitFor(() => expect(read(1)).toBeDefined())
  await act(async () => read(0)!.click())
  await click('button', 'Earlier messages')

  // On to the other chat while the first one's earlier page is still on its way.
  await act(async () => read(1)!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('Summarize the week.'))
  await act(async () => fail(new Error('The workspace did not answer.')))
  expect(container.textContent).toContain('Summarize the week.')
  expect(container.textContent).not.toContain('The workspace did not answer.')
})

it('lists the chats again when asked, so that a turn started since can be stopped', async () => {
  let working = false
  const { admin } = fakeAdmin({ chats: async () => [chatOf(4, 'Chart from the Q3 sheet', working ? { activeAgent: RITA } : {})] })
  await show(admin, settingsAt('content', undefined, true))
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(container.textContent).toContain('Chart from the Q3 sheet'))
  expect(named('button', 'Stop agent')).toBeUndefined()

  working = true
  await click('button', 'Refresh')
  await vi.waitFor(() => expect(named('button', 'Stop agent')).toBeDefined())
})

it('opens the view again from Sharing where it has run out, rather than asking the one that ended', async () => {
  let expired = true
  const { admin, inspectWorkspace } = fakeAdmin({
    observers: async () => {
      if (expired) throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.viewExpired)
      return [{ profile: TOMAS, accountChoices: [{ gatekeeperId: 4, accountId: 3, vendorId: 'google' }] }]
    },
  })
  await show(admin)
  await click('tab', 'Sharing')
  await vi.waitFor(() => expect(container.textContent).toContain('This view has run out. Open it again to go on.'))
  expect(named('button', 'Try again')).toBeUndefined()

  expired = false
  await click('button', 'Open again')
  await vi.waitFor(() => expect(inspectWorkspace).toHaveBeenCalledTimes(2))
  await vi.waitFor(() => expect(container.textContent).toContain('Has got in before'))
})

it('goes by what the workspace lists for a grant of its own, and by the report only for one that covers the account', async () => {
  const until = new Date(Date.now() + 40 * HOUR)
  // The report still shows a grant for this workspace, which has been ended since and is no longer listed.
  await show(fakeAdmin().admin, settingsAt('content'), { id: 'r-1', grant: { scope: 'workspace', expiresAt: until } })
  expect(container.textContent).not.toContain('Content until')
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(named('button', 'Ask to read content')).toBeDefined())
  expect(named('button', 'Read')).toBeUndefined()
})

it('reads under the grant its reporter gave for all their workspaces, which the workspace does not list', async () => {
  const until = new Date(Date.now() + 40 * HOUR)
  await show(fakeAdmin().admin, settingsAt('content'), { id: 'r-1', grant: { scope: 'account', expiresAt: until } })
  expect(container.textContent).toContain('Content until')
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(named('button', 'Read')).toBeDefined())
  expect(named('button', 'Ask to read content')).toBeUndefined()
})

it('offers to stop a turn that waits on a decision, as one that is at work', async () => {
  const { admin } = fakeAdmin({ chats: async () => [chatOf(4, 'Chart from the Q3 sheet', { awaitingDecision: true })] })
  await show(admin, settingsAt('content', undefined, true))
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(named('button', 'Stop agent')).toBeDefined())
})

it('tries an earlier page that failed again from where it failed, with what was read left up', async () => {
  let fails = true
  const { admin, getChat } = fakeAdmin({
    grants: [grant('owner-1', 'owner', 40)],
    getChat: async (_chatId, beforeSequence) => {
      if (beforeSequence === undefined) return { messages: [said(5, 'Latest.')], compacted: { to: 5, summary: 'Earlier.' } }
      if (beforeSequence === 5) return { messages: [said(3, 'Middle.')], compacted: { to: 3, summary: 'Earlier still.' } }
      if (fails) throw new Error('The workspace did not answer.')
      return { messages: [said(1, 'First.')] }
    },
  })
  await show(admin)
  await click('tab', 'Chats')
  await click('button', 'Read')
  await vi.waitFor(() => expect(container.textContent).toContain('Latest.'))
  await click('button', 'Earlier messages')
  await vi.waitFor(() => expect(container.textContent).toContain('Middle.'))

  await click('button', 'Earlier messages')
  await vi.waitFor(() => expect(container.textContent).toContain('Couldn’t read the earlier messages: The workspace did not answer.'))
  // Both pages read so far are still there.
  expect(container.textContent).toContain('Middle.')
  expect(container.textContent).toContain('Latest.')

  fails = false
  await click('button', 'Try again')
  await vi.waitFor(() => expect(container.textContent).toContain('First.'))
  expect(getChat).toHaveBeenLastCalledWith(4, 3)
  expect(container.textContent).toContain('Middle.')
  expect(container.textContent).not.toContain('Couldn’t read the earlier messages')
})

it('reads the grants again with the chats, so that a grant another admin approved meanwhile lets a chat be read', async () => {
  const { admin, lists } = fakeAdmin()
  await show(admin)
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(named('button', 'Ask to read content')).toBeDefined())
  expect(named('button', 'Read')).toBeUndefined()

  lists([grant('admins-1', 'admins', 24)])
  await click('button', 'Refresh')
  await vi.waitFor(() => expect(named('button', 'Read')).toBeDefined())
})

it('puts the chat being read away once no grant lets admins read it', async () => {
  const { admin, lists } = fakeAdmin({
    grants: [grant('owner-1', 'owner', 40)],
    getChat: async () => ({ messages: [said(3, 'Can it follow the data wherever it starts?')], compacted: { to: 3, summary: 'Rita connected the Q3 sheet.' } }),
  })
  await show(admin)
  await click('tab', 'Chats')
  await click('button', 'Read')
  await vi.waitFor(() => expect(container.textContent).toContain('Can it follow the data wherever it starts?'))

  // The grant is ended from the workspace's side, which the page learns as it reads the grants again.
  lists([])
  await click('button', 'Refresh')
  await vi.waitFor(() => expect(container.textContent).not.toContain('Can it follow the data wherever it starts?'))
  expect(named('button', 'Earlier messages')).toBeUndefined()
  expect(named('button', 'Read')).toBeUndefined()
  expect(named('button', 'Reading')).toBeUndefined()
})

it('opens a content view that broke again, rather than asking the one that ended', async () => {
  let breaks = true
  const { admin, inspectWorkspace } = fakeAdmin({
    grants: [grant('owner-1', 'owner', 40)],
    getChat: async () => ({ messages: [said(1, 'Connect the Q3 numbers sheet.')] }),
    contentBreaks: () => (breaks ? new Error('The workspace did not answer.') : undefined),
  })
  await show(admin)
  await click('tab', 'Chats')
  await click('button', 'Read')
  await vi.waitFor(() => expect(container.textContent).toContain('The workspace did not answer.'))
  // Not a refusal the deployment names, and still the view is what failed.
  expect(named('button', 'Try again')).toBeUndefined()

  breaks = false
  const opens = inspectWorkspace.mock.calls.length
  await click('button', 'Open again')
  await vi.waitFor(() => expect(container.textContent).toContain('Connect the Q3 numbers sheet.'))
  expect(inspectWorkspace.mock.calls.length).toBe(opens + 1)
})

it('reads under the grant the workspace lists without naming the report it was opened from', async () => {
  const withListed = fakeAdmin({ grants: [grant('owner-1', 'owner', 40)] })
  await show(withListed.admin, settingsAt('content'), { id: 'r-1' })
  await click('tab', 'Chats')
  await click('button', 'Read')
  await vi.waitFor(() => expect(withListed.inspectWorkspace).toHaveBeenLastCalledWith('ws-1', 'Feedback report r-1', { access: 'content' }))
})

it('reads for the report where its account-wide grant is all there is, and offers to ask once that is refused', async () => {
  const until = new Date(Date.now() + 40 * HOUR)
  const { admin, inspectWorkspace } = fakeAdmin({
    // The reporter ended the grant after the report was read, which only the read can tell.
    getChat: async () => { throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.grantRequired) },
  })
  await show(admin, settingsAt('content'), { id: 'r-1', grant: { scope: 'account', expiresAt: until } })
  await click('tab', 'Chats')
  await click('button', 'Read')
  await vi.waitFor(() => expect(inspectWorkspace).toHaveBeenLastCalledWith('ws-1', 'Feedback report r-1', { access: 'content', forFeedbackReport: 'r-1' }))
  await vi.waitFor(() => expect(named('button', 'Ask to read content')).toBeDefined())
  expect(named('button', 'Read')).toBeUndefined()
  expect(container.textContent).not.toContain('Content until')
})

it('does not say admins can go on reading under another grant while the deployment is below Content', async () => {
  const { admin } = fakeAdmin({ grants: [grant('owner-1', 'owner', 40), grant('admins-1', 'admins', 5)] })
  await show(admin, settingsAt('metadata'))
  await click('button', 'End admins’ grant')
  await vi.waitFor(() => expect(document.body.textContent).toContain('The grant the admins approved ends now, for every admin.'))
  expect(document.body.textContent).not.toContain('can still read')
})

it('offers to restart a workspace that cannot be looked into, where the deployment lets admins change one', async () => {
  const { admin, writeWorkspace } = fakeAdmin({ refuses: createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.accessOff) })
  await render(admin, settingsAt('metadata', undefined, true))
  await vi.waitFor(() => expect(container.textContent).toContain('Inspection is turned off on this deployment.'))
  await click('button', 'Restart')
  // The dialog's own button, which is named as the one that opened it.
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] button[type="submit"]')).not.toBeNull())
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]')!.click())
  await vi.waitFor(() => expect(writeWorkspace).toHaveBeenCalledWith('ws-1', 'restartWorkspace', expect.anything(), 'Feedback report r-1'))
})

it('says the view ended once the workspace is restarted from it, and opens another when asked', async () => {
  const { admin, inspectWorkspace, writeWorkspace } = fakeAdmin()
  await show(admin, settingsAt('metadata', undefined, true))
  expect(inspectWorkspace).toHaveBeenCalledTimes(1)
  await click('button', 'Restart')
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] button[type="submit"]')).not.toBeNull())
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]')!.click())
  await vi.waitFor(() => expect(writeWorkspace).toHaveBeenCalledWith('ws-1', 'restartWorkspace', expect.anything(), 'Feedback report r-1'))

  // The view it was restarted from answers nothing more, and is not asked: nothing opens
  // another until the admin does, by when the workspace is back.
  await vi.waitFor(() => expect(container.textContent).toContain('The workspace was restarted, which ended every session on it and this view with them.'))
  expect(named('tab', 'Summary')).toBeUndefined()
  expect(inspectWorkspace).toHaveBeenCalledTimes(1)

  await click('button', 'Open again')
  await vi.waitFor(() => expect(named('tab', 'Summary')).toBeDefined())
  expect(inspectWorkspace).toHaveBeenCalledTimes(2)
})

it('offers no restart for one that cannot be looked into where the deployment lets admins change none', async () => {
  const { admin } = fakeAdmin({ refuses: createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.accessOff) })
  await render(admin, settingsAt('metadata'))
  await vi.waitFor(() => expect(container.textContent).toContain('Inspection is turned off on this deployment.'))
  expect(named('button', 'Restart')).toBeUndefined()
})

it('reads who it is shared with again when asked, so that someone who has got in since is no longer said to be refused', async () => {
  let refused = true
  const { admin } = fakeAdmin({
    observers: async () => refused
      ? [{ profile: TOMAS, accountChoices: [], lastRefusal: { at: new Date(), connections: [{ gatekeeperId: 4, vendorId: 'google', cause: 'requirements_denied' }] } }]
      : [{ profile: TOMAS, accountChoices: [{ gatekeeperId: 4, accountId: 3, vendorId: 'google' }] }],
  })
  await show(admin)
  await click('tab', 'Sharing')
  await vi.waitFor(() => expect(container.textContent).toContain('Refused'))

  refused = false
  await click('button', 'Refresh')
  await vi.waitFor(() => expect(container.textContent).toContain('Has got in before'))
  expect(container.textContent).not.toContain('Refused')
})

it('goes by the report’s grant again on Refresh, after a read under it was refused for want of one', async () => {
  const until = new Date(Date.now() + 40 * HOUR)
  // The owner's account could not be asked, so the read was refused though the grant stands.
  let refused = true
  const { admin } = fakeAdmin({
    getChat: async () => {
      if (refused) throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.grantRequired)
      return { messages: [said(1, 'Connect the Q3 numbers sheet.')] }
    },
  })
  await show(admin, settingsAt('content'), { id: 'r-1', grant: { scope: 'account', expiresAt: until } })
  await click('tab', 'Chats')
  await click('button', 'Read')
  await vi.waitFor(() => expect(named('button', 'Ask to read content')).toBeDefined())

  refused = false
  await click('button', 'Refresh')
  await click('button', 'Read')
  await vi.waitFor(() => expect(container.textContent).toContain('Connect the Q3 numbers sheet.'))
})

it('goes on reading under the report’s grant when an earlier page of a chat read before is refused for want of one', async () => {
  const until = new Date(Date.now() + 40 * HOUR)
  let fail!: (error: Error) => void
  const { admin } = fakeAdmin({
    chats: async () => [chatOf(4, 'Chart from the Q3 sheet'), chatOf(5, 'Weekly summary')],
    getChat: (chatId, beforeSequence) => chatId === 5
      ? Promise.resolve({ messages: [said(1, 'Summarize the week.')] })
      : beforeSequence === undefined
        ? Promise.resolve({ messages: [said(3, 'Can it follow the data wherever it starts?')], compacted: { to: 3, summary: 'Rita connected the Q3 sheet.' } })
        : new Promise((_resolve, reject) => { fail = reject }),
  })
  await show(admin, settingsAt('content'), { id: 'r-1', grant: { scope: 'account', expiresAt: until } })
  await click('tab', 'Chats')
  const read = (index: number) => [...container.querySelectorAll('button')].filter((button) => ['Read', 'Reading'].includes(button.textContent?.trim() ?? ''))[index]
  await vi.waitFor(() => expect(read(1)).toBeDefined())
  await act(async () => read(0)!.click())
  await click('button', 'Earlier messages')
  await act(async () => read(1)!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('Summarize the week.'))

  await act(async () => fail(createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.grantRequired)))
  // The chat being read is still open, and still offered: that refusal was not of it.
  expect(container.textContent).toContain('Summarize the week.')
  expect(read(1)).toBeDefined()
  expect(named('button', 'Ask to read content')).toBeUndefined()
})

it('takes focus to the chat being read as it opens, and back to its line’s Read when it is closed', async () => {
  const { admin } = fakeAdmin({
    grants: [grant('owner-1', 'owner', 40)],
    chats: async () => [chatOf(4, 'Chart from the Q3 sheet'), chatOf(5, 'Weekly summary')],
    getChat: async () => ({ messages: [said(1, 'Summarize the week.')] }),
  })
  await show(admin)
  await click('tab', 'Chats')
  const read = (index: number) => [...container.querySelectorAll('button')].filter((button) => ['Read', 'Reading'].includes(button.textContent?.trim() ?? ''))[index]
  await vi.waitFor(() => expect(read(1)).toBeDefined())
  await act(async () => read(1)!.click())
  // The reader is under the whole list: its heading has focus, which brings it into view.
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('Weekly summary'))
  expect(document.activeElement?.tagName).toBe('H3')

  await click('button', 'Close')
  await vi.waitFor(() => expect(document.activeElement).toBe(read(1)))
})

it('puts the chat away and has the settings read again when a read is refused because content was turned off', async () => {
  const { admin } = fakeAdmin({
    grants: [grant('owner-1', 'owner', 40)],
    // Another admin lowered the level after the settings were read.
    getChat: async (_chatId, beforeSequence) => {
      if (beforeSequence !== undefined) throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.contentOff)
      return { messages: [said(3, 'Can it follow the data wherever it starts?')], compacted: { to: 3, summary: 'Rita connected the Q3 sheet.' } }
    },
  })
  await show(admin)
  await click('tab', 'Chats')
  await click('button', 'Read')
  await vi.waitFor(() => expect(container.textContent).toContain('Can it follow the data wherever it starts?'))

  await click('button', 'Earlier messages')
  await vi.waitFor(() => expect(settingsStale).toHaveBeenCalledTimes(1))
  expect(container.textContent).not.toContain('Can it follow the data wherever it starts?')
  expect(named('button', 'Open again')).toBeUndefined()
})

it('has the settings read again on Refresh, so that a grant still live lets a chat be read once the level is back at Content', async () => {
  const { admin } = fakeAdmin({ grants: [grant('admins-1', 'admins', 24)] })
  await show(admin, settingsAt('metadata'))
  await click('tab', 'Chats')
  await vi.waitFor(() => expect(container.textContent).toContain('Chart from the Q3 sheet'))
  expect(named('button', 'Read')).toBeUndefined()

  await click('button', 'Refresh')
  expect(settingsStale).toHaveBeenCalledTimes(1)
  // Another admin has put the level back since, which the settings read again say.
  await render(admin, settingsAt('content'))
  await vi.waitFor(() => expect(named('button', 'Read')).toBeDefined())
})

it('names the gadget whose open was refused, so that it is told from another that reaches the same connection', async () => {
  const { admin } = fakeAdmin({
    observers: async () => [{ profile: TOMAS, accountChoices: [], lastRefusal: { at: new Date(), gadgetId: 9, connections: [{ gatekeeperId: 4, vendorId: 'google', cause: 'requirements_denied' }] } }],
  })
  await show(admin)
  await click('tab', 'Sharing')
  // The workspace this one stands in for lists no gadget, as once the one refused is deleted.
  await vi.waitFor(() => expect(container.textContent).toContain('when they last tried to open gadget 9, which it no longer lists'))
})

it('has the report it was opened from read again on Refresh, for a grant renewed since', async () => {
  const until = new Date(Date.now() + 40 * HOUR)
  await show(fakeAdmin().admin, settingsAt('content'), { id: 'r-1', grant: { scope: 'account', expiresAt: until } })
  await click('tab', 'Chats')
  await click('button', 'Refresh')
  expect(refreshReport).toHaveBeenCalledTimes(1)
})

it('offers to ask again once the grant a request gave has been ended', async () => {
  const { admin } = fakeAdmin({ approves: grant('admins-1', 'admins', 24) })
  await show(admin, settingsAt('content', true))
  await click('tab', 'Chats')
  await click('button', 'Let admins read content')
  await click('button', 'Let admins read')
  await vi.waitFor(() => expect(named('button', 'Read')).toBeDefined())

  await click('tab', 'Summary')
  await click('button', 'End admins’ grant')
  await click('button', 'End grant')
  await click('tab', 'Chats')
  // What came of the request no longer stands in the way of another.
  await vi.waitFor(() => expect(named('button', 'Let admins read content')).toBeDefined())
  expect(named('button', 'Read')).toBeUndefined()
})

