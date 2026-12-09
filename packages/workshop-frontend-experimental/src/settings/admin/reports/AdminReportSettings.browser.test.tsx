/* eslint-disable react/react-in-jsx-scope */
// The Reports part in Chromium: going into a report and back, where focus lands, and the thread's
// composer, which starts as a note for the admins alone.

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AdminIssueReport, AdminSettingsView, IssueReportEntry } from '@gadgets/workshop-shared/api'
import { AdminCapabilityProvider, type AdminCapability } from '../AdminContext'
import { AdminReportSettings } from '../AdminReportSettings'

// Issue reports shown, as the deployment and the user's flag say (see useIssueReportsShown()).
vi.mock('@/issueReports/IssueReportsContext', async (original) => ({
  ...(await original<typeof import('@/issueReports/IssueReportsContext')>()),
  useIssueReportsShown: () => true,
}))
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

const REPORT: AdminIssueReport = {
  id: 'r-1', text: 'The chart is blank', priority: 'high', status: 'new', filedAt: new Date(), updatedAt: new Date(),
  reporter: { id: 'rita', name: 'Rita' }, context: { workspaceId: 'ws-1' }, images: [], links: [],
}

const fakeAdmin = () => {
  let entries: IssueReportEntry[] = []
  let held = false
  let links = ['https://tickets.example/1']
  const addIssueReportEntry = vi.fn<(id: string, text: string, visibility: IssueReportEntry['visibility']) => Promise<IssueReportEntry>>(async (_id, text, visibility) => {
    entries = [...entries, { id: `e-${entries.length}`, at: new Date(), author: { id: 'ada', name: 'Ada' }, visibility, via: 'api', text }]
    return entries.at(-1)!
  })
  const admin = {
    whoami: async () => ({ id: 'ada', name: 'Ada' }),
    getSettings: async () => ({ issueReportRetentionDays: { effective: 90, chosen: 90, min: 90 } }) as AdminSettingsView,
    listIssueReports: async () => ({ reports: [REPORT] }),
    getIssueReport: async () => ({ ...REPORT, links, ...(held ? { assignee: { id: 'ada', name: 'Ada', at: new Date() } } : {}), entries }),
    setIssueReportLinks: async (_id: string, next: string[]) => { links = next },
    claimIssueReport: async () => { held = true },
    releaseIssueReport: async () => { held = false },
    addIssueReportEntry,
    [Symbol.dispose]: () => {},
  } as unknown as AdminCapability
  return { admin, addIssueReportEntry }
}

const Harness = ({ admin, onAudit }: { admin: AdminCapability; onAudit: (id: string) => void }) => {
  const [report, setReport] = useState<string>()
  return (
    <AdminCapabilityProvider admin={admin}>
      <AdminReportSettings reportId={report} onOpenReport={setReport} onShowWorkspaceAudit={onAudit} workspaceAuditHref={(id) => `/settings?section=admin-audit&workspace=${id}`} />
    </AdminCapabilityProvider>
  )
}

// Types into the thread's composer.
const type = async (text: string) => {
  const field = container.querySelector<HTMLTextAreaElement>('form textarea')!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const buttonNamed = (name: string) => [...container.querySelectorAll('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent) === name)
const enabled = (button: HTMLButtonElement | undefined) =>
  button !== undefined && !button.hasAttribute('disabled') && button.getAttribute('aria-disabled') !== 'true'

it('opens a report from its row, and back on its list gives that row focus', async () => {
  const onAudit = vi.fn<(id: string) => void>()
  await act(async () => root.render(<Harness admin={fakeAdmin().admin} onAudit={onAudit} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())

  await act(async () => buttonNamed('The chart is blank')!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('Where the reporter was'))
  // The row that opened it is gone: the way back has focus.
  expect(document.activeElement).toBe(buttonNamed('All reports'))
  // A link, so that the log opens in another tab and the report, with any draft, stays.
  const audit = [...container.querySelectorAll('a')].find((link) => link.textContent === 'See in the Audit log')!
  expect(audit.getAttribute('href')).toBe('/settings?section=admin-audit&workspace=ws-1')
  await act(async () => audit.click())
  expect(onAudit).toHaveBeenCalledWith('ws-1')

  await act(async () => buttonNamed('All reports')!.click())
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('The chart is blank')))
})

it('writes a note for the admins alone unless Public is chosen', async () => {
  const { admin, addIssueReportEntry } = fakeAdmin()
  await act(async () => root.render(<Harness admin={admin} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())
  await act(async () => buttonNamed('The chart is blank')!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('Only admins read this note.'))

  await type('Looking into it.')
  await act(async () => buttonNamed('Add admins-only note')!.click())
  await vi.waitFor(() => expect(addIssueReportEntry).toHaveBeenCalledWith('r-1', 'Looking into it.', 'admins'))
  await vi.waitFor(() => expect(container.textContent).toContain('Looking into it.'))
})

it('keeps focus in the assignee control as Assign to me and Release take each other’s place', async () => {
  await act(async () => root.render(<Harness admin={fakeAdmin().admin} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())
  await act(async () => buttonNamed('The chart is blank')!.click())
  await vi.waitFor(() => expect(buttonNamed('Assign to me')).toBeDefined())

  buttonNamed('Assign to me')!.focus()
  await act(async () => buttonNamed('Assign to me')!.click())
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Release')))
  await act(async () => buttonNamed('Release')!.click())
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Assign to me')))
})

it('gives the first row Load more added focus, as the button goes with the last page', async () => {
  const { admin } = fakeAdmin()
  const second = { ...REPORT, id: 'r-2', text: 'The export is empty' }
  const paged = {
    ...admin,
    listIssueReports: async ({ cursor }: { cursor?: string }) => cursor === undefined
      ? { reports: [REPORT], nextCursor: '1' }
      : { reports: [second] },
  } as unknown as AdminCapability
  await act(async () => root.render(<Harness admin={paged} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('Load more')).toBeDefined())

  buttonNamed('Load more')!.focus()
  await act(async () => buttonNamed('Load more')!.click())
  await vi.waitFor(() => expect(buttonNamed('The export is empty')).toBeDefined())
  expect(buttonNamed('Load more')).toBeUndefined()
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('The export is empty')))
})

it('drops a further page asked for after a list that the same filters have loaded again since', async () => {
  const { admin } = fakeAdmin()
  const second = { ...REPORT, id: 'r-2', text: 'The export is empty' }
  // The second page is slow to answer, and meanwhile the admin filters by the workspace and back.
  const late = Promise.withResolvers<{ reports: AdminIssueReport[] }>()
  const paged = {
    ...admin,
    listIssueReports: async ({ cursor }: { cursor?: string }) => cursor === undefined
      ? { reports: [REPORT], nextCursor: '1' }
      : late.promise,
  } as unknown as AdminCapability
  await act(async () => root.render(<Harness admin={paged} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('Load more')).toBeDefined())

  await act(async () => buttonNamed('Load more')!.click())
  await act(async () => buttonNamed('Show only reports naming workspace ws-1')!.click())
  await vi.waitFor(() => expect(buttonNamed('Clear filters')).toBeDefined())
  await act(async () => buttonNamed('Clear filters')!.click())
  await vi.waitFor(() => expect(enabled(buttonNamed('Load more'))).toBe(true))

  await act(async () => late.resolve({ reports: [second] }))

  expect(buttonNamed('The export is empty')).toBeUndefined()
  expect(enabled(buttonNamed('Load more'))).toBe(true)
})

it('gives the list focus after Try again, and Try again once more when the load fails again', async () => {
  const { admin } = fakeAdmin()
  let fails = 2
  const flaky = {
    ...admin,
    listIssueReports: async () => {
      if (fails-- > 0) throw new Error('unavailable')
      return { reports: [REPORT] }
    },
  } as unknown as AdminCapability
  await act(async () => root.render(<Harness admin={flaky} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('Try again')).toBeDefined())

  buttonNamed('Try again')!.focus()
  await act(async () => buttonNamed('Try again')!.click())
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Try again')))

  await act(async () => buttonNamed('Try again')!.click())
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())
  expect(document.activeElement).toBe(container.querySelector('[aria-busy]'))
})

it('gives Refresh focus back once the list it reads again answers', async () => {
  const { admin } = fakeAdmin()
  let answer: PromiseWithResolvers<void> | undefined
  const slow = {
    ...admin,
    listIssueReports: async () => {
      await answer?.promise
      return { reports: [REPORT] }
    },
  } as unknown as AdminCapability
  await act(async () => root.render(<Harness admin={slow} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())

  answer = Promise.withResolvers()
  buttonNamed('Refresh')!.focus()
  await act(async () => buttonNamed('Refresh')!.click())
  expect(buttonNamed('Refresh')!.hasAttribute('disabled') || buttonNamed('Refresh')!.getAttribute('aria-disabled') === 'true').toBe(true)
  await act(async () => answer!.resolve())

  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Refresh')))
})

it('gives the link field focus once a removed link has taken its button with it', async () => {
  await act(async () => root.render(<Harness admin={fakeAdmin().admin} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())
  await act(async () => buttonNamed('The chart is blank')!.click())
  const remove = 'Remove the link https://tickets.example/1'
  await vi.waitFor(() => expect(buttonNamed(remove)).toBeDefined())

  buttonNamed(remove)!.focus()
  await act(async () => buttonNamed(remove)!.click())
  await vi.waitFor(() => expect(buttonNamed(remove)).toBeUndefined())
  await vi.waitFor(() => expect(document.activeElement).toBe(container.querySelector('input[placeholder="https://…"]')))
})
