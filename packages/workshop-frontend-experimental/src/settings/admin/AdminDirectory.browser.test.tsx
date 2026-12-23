/* eslint-disable react/react-in-jsx-scope */
// The people and workspaces part across a reconnect, in Chromium: what was searched for, what
// was found and the tab that was open stay, nothing is asked over the lost connection, and
// what shows is read again over the next.

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AdminUserRecord, AdminWorkspaceDescription, AdminWorkspaceRecord, AiChatMetadata } from '@gadgets/workshop-shared/api'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { AdminProvider, type AdminCapability } from './AdminContext'
import { AdminDirectory, type DirectoryList } from './AdminDirectory'
import { reasonKey, targetKey, type InspectTarget } from './directory/inspectTarget'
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

const RITA = { type: 'user', id: 'rita@example.test', name: 'Rita Reporter' } as const
const USERS: AdminUserRecord[] = [{ ...RITA, isAdmin: false, created: new Date(), lastLogin: new Date() }]
const WORKSPACES: AdminWorkspaceRecord[] = [{ id: 'ws-1', title: 'Quarterly numbers', owner: RITA, created: new Date() }]

// One connection's capability, with what was asked of it.
const connection = () => {
  const listUsers = vi.fn<(options: { query?: string }) => Promise<{ users: AdminUserRecord[] }>>(async () => ({ users: USERS }))
  const inspectWorkspace = vi.fn<(id: string, reason: string) => object>(() => ({
    describe: async () => ({
      id: 'ws-1', title: 'Quarterly numbers', totalCost: 0, containsRestrictedData: false, ownerInvitesOnly: false, owner: RITA,
      collaborators: [], access: 'metadata', workpieces: [], grants: [], expiresAt: new Date(Date.now() + 3_600_000),
    }) as unknown as AdminWorkspaceDescription,
    getDiagnostics: () => new Promise<never>(() => {}),
    listChats: async () => [{ id: 4, title: 'Chart from the Q3 sheet', started: new Date(), lastActive: new Date(), mode: 'review' }] as unknown as AiChatMetadata[],
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  }))
  const admin = { listUsers, listWorkspaces: async () => ({ workspaces: WORKSPACES }), inspectWorkspace, [Symbol.dispose]: () => {} } as unknown as AdminCapability
  const session = { api: { getAdminApi: () => admin }, reconnecting: false } as unknown as ApiSession
  return { session, listUsers, inspectWorkspace }
}

const Harness = ({ session, start, reportId }: { session: ApiSession; start?: InspectTarget; reportId?: string }) => {
  const [list, setList] = useState<DirectoryList>('people')
  const [target, setTarget] = useState(start)
  const [reasons, setReasons] = useState<ReadonlyMap<string, string>>(new Map(start ? [[targetKey(start), 'Looking into a report']] : []))
  return (
    <ApiContext value={session}>
      <AdminProvider enabled>
        <AdminDirectory list={list} onListChange={setList} target={target} onOpen={setTarget} reasons={reasons} reportId={reportId}
          onReason={(opened, reason) => setReasons((given) => new Map(given).set(reasonKey(opened, reportId), reason))} />
      </AdminProvider>
    </ApiContext>
  )
}

const search = () => container.querySelector<HTMLInputElement>('input')!
const type = async (text: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(search(), text)
    search().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const tab = (name: string) => [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((element) => element.textContent?.trim() === name)

it('keeps the search and what it found across a reconnect, and searches again over the next connection', async () => {
  const first = connection()
  await act(async () => root.render(<Harness session={first.session} />))
  await vi.waitFor(() => expect(container.textContent).toContain('Rita Reporter'))
  await type('rita')
  await vi.waitFor(() => expect(first.listUsers).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'rita' })))
  const asked = first.listUsers.mock.calls.length

  // The connection is lost: what was found stays, and what is typed meanwhile is not searched for over it.
  await act(async () => root.render(<Harness session={{ ...first.session, reconnecting: true }} />))
  await type('rita r')
  await new Promise((resolve) => setTimeout(resolve, 400))
  expect(first.listUsers).toHaveBeenCalledTimes(asked)
  expect(container.textContent).toContain('Rita Reporter')
  expect(search().value).toBe('rita r')

  // The next connection's capability searches for what is typed, with the listing still up.
  const second = connection()
  await act(async () => root.render(<Harness session={second.session} />))
  await vi.waitFor(() => expect(second.listUsers).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'rita r' })))
  expect(search().value).toBe('rita r')
  expect(container.textContent).toContain('Rita Reporter')
  expect(first.listUsers).toHaveBeenCalledTimes(asked)
})

it('keeps the tab a workspace is open on across a reconnect, and opens it again over the next connection', async () => {
  const first = connection()
  await act(async () => root.render(<Harness session={first.session} start={{ workspace: 'ws-1' }} />))
  await vi.waitFor(() => expect(tab('Chats')).toBeDefined())
  await act(async () => tab('Chats')!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('Chart from the Q3 sheet'))

  await act(async () => root.render(<Harness session={{ ...first.session, reconnecting: true }} start={{ workspace: 'ws-1' }} />))
  // Left as it is: nothing says the view ended, and what was read stays.
  expect(tab('Chats')?.getAttribute('aria-selected')).toBe('true')
  expect(container.textContent).toContain('Chart from the Q3 sheet')

  const second = connection()
  await act(async () => root.render(<Harness session={second.session} start={{ workspace: 'ws-1' }} />))
  await vi.waitFor(() => expect(second.inspectWorkspace).toHaveBeenCalledWith('ws-1', 'Looking into a report'))
  expect(first.inspectWorkspace).toHaveBeenCalledTimes(1)
  expect(tab('Chats')?.getAttribute('aria-selected')).toBe('true')
  expect(container.textContent).toContain('Chart from the Q3 sheet')
})

it('asks whether to go on without a report that could not be read before it asks why', async () => {
  const first = connection()
  // The report the workspace was opened from cannot be read.
  const session = { ...first.session, api: { getAdminApi: () => ({ ...(first.session.api as unknown as { getAdminApi: () => object }).getAdminApi(), getFeedbackReport: async () => { throw new Error('The connection was lost.') } }) } } as unknown as ApiSession
  // As the address keeps them: a target opened with no report named is opened without one.
  const Opened = () => {
    const [opened, setOpened] = useState<{ target?: InspectTarget; report?: string }>({ target: { workspace: 'ws-1' }, report: 'r-1' })
    return (
      <ApiContext value={session}>
        <AdminProvider enabled>
          <AdminDirectory list="people" onListChange={() => {}} target={opened.target} onOpen={(target) => setOpened({ target })} reasons={new Map()} reportId={opened.report} onReason={() => {}} />
        </AdminProvider>
      </ApiContext>
    )
  }
  await act(async () => root.render(<Opened />))
  await vi.waitFor(() => expect(container.textContent).toContain('Couldn’t read the feedback report this was opened from: The connection was lost.'))
  // No question is open over the way to read it again.
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  const button = (name: string) => [...container.querySelectorAll('button')].find((element) => element.textContent === name)
  expect(button('Try again')).toBeDefined()

  // Going on without it takes the report out of the address, so the reason is asked for the
  // workspace alone, and starts from nothing of the report.
  await act(async () => button('Go on without it')!.click())
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull())
  expect(container.textContent).not.toContain('Couldn’t read the feedback report')
  expect(document.querySelector<HTMLTextAreaElement | HTMLInputElement>('[role="dialog"] textarea, [role="dialog"] input')?.value).toBe('')
})

