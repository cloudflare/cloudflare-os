/* eslint-disable react/react-in-jsx-scope */
// The Reports part in Chromium: going into a report and back, where focus lands, the thread's
// composer, which starts as a note for the admins alone, and the priority an admin gives a report.

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AdminFeedbackReport, AdminFeedbackReportQuery, AdminSettingsView, FeedbackReportEntry, FeedbackReportPriority } from '@gadgets/workshop-shared/api'
import { AdminCapabilityProvider, type AdminCapability } from '../AdminContext'
import { AdminReportSettings } from '../AdminReportSettings'
import { createReportDrafts } from './reportDrafts'

// Feedback reports shown, as the deployment and the user's flag say (see useFeedbackReportsShown()).
vi.mock('@/feedbackReports/FeedbackReportsContext', async (original) => ({
  ...(await original<typeof import('@/feedbackReports/FeedbackReportsContext')>()),
  useFeedbackReportsShown: () => true,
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

const REPORT: AdminFeedbackReport = {
  id: 'r-1', text: 'The chart is blank', status: 'new', filedAt: new Date(), updatedAt: new Date(),
  reporter: { id: 'rita', name: 'Rita' }, context: { workspaceId: 'ws-1' }, images: [], links: [],
}

const fakeAdmin = (priority?: FeedbackReportPriority) => {
  let entries: FeedbackReportEntry[] = []
  let held = false
  let links = ['https://tickets.example/1']
  const addFeedbackReportEntry = vi.fn<(id: string, text: string, visibility: FeedbackReportEntry['visibility']) => Promise<FeedbackReportEntry>>(async (_id, text, visibility) => {
    entries = [...entries, { id: `e-${entries.length}`, at: new Date(), author: { id: 'ada', name: 'Ada' }, visibility, via: 'api', text }]
    return entries.at(-1)!
  })
  // The report as the server holds it: its priority only once an admin set one.
  const stored = () => ({ ...REPORT, ...(priority && { priority }) })
  const listFeedbackReports = vi.fn<(query: AdminFeedbackReportQuery) => Promise<{ reports: AdminFeedbackReport[] }>>(async (query) => ({
    reports: [stored()].filter((report) => (!query.priority || report.priority === query.priority) && (!query.unprioritized || report.priority === undefined)),
  }))
  const setFeedbackReportPriority = vi.fn<(id: string, next: FeedbackReportPriority | null) => Promise<void>>(async (_id, next) => { priority = next ?? undefined })
  const admin = {
    whoami: async () => ({ id: 'ada', name: 'Ada' }),
    getSettings: async () => ({ feedbackReportRetentionDays: { effective: 90, chosen: 90, min: 90 } }) as AdminSettingsView,
    listFeedbackReports,
    getFeedbackReport: async () => ({ ...stored(), links, ...(held ? { assignee: { id: 'ada', name: 'Ada', at: new Date() } } : {}), entries }),
    setFeedbackReportPriority,
    setFeedbackReportLinks: async (_id: string, next: string[]) => { links = next },
    claimFeedbackReport: async () => { held = true },
    releaseFeedbackReport: async () => { held = false },
    addFeedbackReportEntry,
    [Symbol.dispose]: () => {},
  } as unknown as AdminCapability
  return { admin, addFeedbackReportEntry, listFeedbackReports, setFeedbackReportPriority }
}

const Harness = ({ admin, onAudit }: { admin: AdminCapability; onAudit: (id: string) => void }) => {
  const [report, setReport] = useState<string>()
  return (
    <AdminCapabilityProvider admin={admin}>
      <AdminReportSettings reportId={report} onOpenReport={setReport} onShowWorkspaceAudit={onAudit} workspaceAuditHref={(id) => `/admin?section=audit&workspace=${id}`} />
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
  const audit = [...container.querySelectorAll('a')].find((link) => link.textContent === 'Audit records')!
  expect(audit.getAttribute('href')).toBe('/admin?section=audit&workspace=ws-1')
  await act(async () => audit.click())
  expect(onAudit).toHaveBeenCalledWith('ws-1')

  await act(async () => buttonNamed('All reports')!.click())
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('The chart is blank')))
})

it('writes a note for the admins alone unless Public is chosen', async () => {
  const { admin, addFeedbackReportEntry } = fakeAdmin()
  await act(async () => root.render(<Harness admin={admin} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())
  await act(async () => buttonNamed('The chart is blank')!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('Only admins read this note.'))

  await type('Looking into it.')
  await act(async () => buttonNamed('Add admins-only note')!.click())
  await vi.waitFor(() => expect(addFeedbackReportEntry).toHaveBeenCalledWith('r-1', 'Looking into it.', 'admins'))
  await vi.waitFor(() => expect(container.textContent).toContain('Looking into it.'))
})

it('keeps an unsent reply, and who it is for, when the part is left by one of the report’s ways out and come back to', async () => {
  const { admin } = fakeAdmin()
  const drafts = createReportDrafts()
  // The Reports part with the report open, as the admin area shows it and takes it away again.
  const part = <AdminCapabilityProvider admin={admin}><AdminReportSettings reportId="r-1" onOpenReport={() => {}} onInspect={() => {}} drafts={drafts} /></AdminCapabilityProvider>
  await act(async () => root.render(part))
  await vi.waitFor(() => expect(container.textContent).toContain('Only admins read this note.'))
  await type('Which sheet did you connect?')

  // Inspect workspace goes to another part, which takes this one with its composer away.
  await act(async () => root.render(<p>People and workspaces</p>))
  expect(container.querySelector('form textarea')).toBeNull()

  await act(async () => root.render(part))
  await vi.waitFor(() => expect(container.querySelector<HTMLTextAreaElement>('form textarea')?.value).toBe('Which sheet did you connect?'))
  drafts.clear()
})

it('leaves a reply written since alone when an earlier one finishes sending after the part was left', async () => {
  const { admin } = fakeAdmin()
  const drafts = createReportDrafts()
  // An entry that is sent only once the test says so.
  let finish!: () => void
  const slow = { ...admin, addFeedbackReportEntry: () => new Promise<void>((resolve) => { finish = resolve }) } as unknown as AdminCapability
  const part = <AdminCapabilityProvider admin={slow}><AdminReportSettings reportId="r-1" onOpenReport={() => {}} onInspect={() => {}} drafts={drafts} /></AdminCapabilityProvider>
  await act(async () => root.render(part))
  await vi.waitFor(() => expect(container.textContent).toContain('Only admins read this note.'))
  await type('First reply')
  await act(async () => buttonNamed('Add admins-only note')!.click())

  // Left while it is on its way, and come back to: it is shown still being sent, not to send again.
  await act(async () => root.render(<p>People and workspaces</p>))
  await act(async () => root.render(part))
  await vi.waitFor(() => expect(container.querySelector<HTMLTextAreaElement>('form textarea')?.value).toBe('First reply'))
  expect(enabled(buttonNamed('Sending…'))).toBe(false)
  await type('A different reply')

  await act(async () => finish())
  expect(container.querySelector<HTMLTextAreaElement>('form textarea')?.value).toBe('A different reply')
  expect(drafts.of('r-1')?.text).toBe('A different reply')
  await vi.waitFor(() => expect(enabled(buttonNamed('Add admins-only note'))).toBe(true))
  drafts.clear()
})

it('shows a reply that fails to send to the composer that is open by then, with what was written', async () => {
  const { admin } = fakeAdmin()
  const drafts = createReportDrafts()
  let fail!: (error: Error) => void
  const slow = { ...admin, addFeedbackReportEntry: () => new Promise<void>((_resolve, reject) => { fail = reject }) } as unknown as AdminCapability
  const part = <AdminCapabilityProvider admin={slow}><AdminReportSettings reportId="r-1" onOpenReport={() => {}} onInspect={() => {}} drafts={drafts} /></AdminCapabilityProvider>
  await act(async () => root.render(part))
  await vi.waitFor(() => expect(container.textContent).toContain('Only admins read this note.'))
  await type('First reply')
  await act(async () => buttonNamed('Add admins-only note')!.click())
  await act(async () => root.render(<p>People and workspaces</p>))
  await act(async () => root.render(part))
  await vi.waitFor(() => expect(container.querySelector<HTMLTextAreaElement>('form textarea')?.value).toBe('First reply'))

  await act(async () => fail(new Error('The thread is full.')))
  await vi.waitFor(() => expect(container.textContent).toContain('Couldn’t add to the thread: The thread is full.'))
  expect(container.querySelector<HTMLTextAreaElement>('form textarea')?.value).toBe('First reply')
  expect(enabled(buttonNamed('Add admins-only note'))).toBe(true)
  drafts.clear()
})

it('opens narrowed as it was left, and tells what it is narrowed to as that changes, for the page to keep', async () => {
  const { admin, listFeedbackReports } = fakeAdmin()
  const narrowed = vi.fn<(filter: object) => void>()
  await act(async () => root.render(
    <AdminCapabilityProvider admin={admin}>
      <AdminReportSettings reportId={undefined} onOpenReport={() => {}} initialFilter={{ unassigned: true }} onFilterChange={narrowed} />
    </AdminCapabilityProvider>,
  ))
  // As it was left: the listing is asked for narrowed so.
  await vi.waitFor(() => expect(listFeedbackReports).toHaveBeenLastCalledWith(expect.objectContaining({ unassigned: true })))
  await vi.waitFor(() => expect(buttonNamed('Clear filters')).toBeDefined())
  await act(async () => buttonNamed('Clear filters')!.click())
  expect(narrowed).toHaveBeenLastCalledWith({})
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
    listFeedbackReports: async ({ cursor }: { cursor?: string }) => cursor === undefined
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
  const late = Promise.withResolvers<{ reports: AdminFeedbackReport[] }>()
  const paged = {
    ...admin,
    listFeedbackReports: async ({ cursor }: { cursor?: string }) => cursor === undefined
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
    listFeedbackReports: async () => {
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
    listFeedbackReports: async () => {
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

// Chooses `option` in the select whose button is named `select`, as "Priority: High".
const choose = async (select: string, option: string) => {
  await act(async () => buttonNamed(select)!.click())
  await vi.waitFor(() => expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull())
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((radio) => radio.textContent === option)!
  await act(async () => item.click())
}

it('sets a report’s priority from its detail, and clears it, with focus kept on the select', async () => {
  const { admin, setFeedbackReportPriority } = fakeAdmin()
  await act(async () => root.render(<Harness admin={admin} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())
  await act(async () => buttonNamed('The chart is blank')!.click())
  await vi.waitFor(() => expect(buttonNamed('Priority: No priority')).toBeDefined())

  await choose('Priority: No priority', 'High')
  await vi.waitFor(() => expect(setFeedbackReportPriority).toHaveBeenCalledWith('r-1', 'high'))
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Priority: High')))

  await choose('Priority: High', 'No priority')
  await vi.waitFor(() => expect(setFeedbackReportPriority).toHaveBeenLastCalledWith('r-1', null))
  await vi.waitFor(() => expect(document.activeElement).toBe(buttonNamed('Priority: No priority')))
  expect(setFeedbackReportPriority).toHaveBeenCalledTimes(2)
})

it('says why a priority could not be set, and shows the one the report has', async () => {
  const { admin, setFeedbackReportPriority } = fakeAdmin('low')
  setFeedbackReportPriority.mockRejectedValueOnce(new Error('The report is gone.'))
  await act(async () => root.render(<Harness admin={admin} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())
  await act(async () => buttonNamed('The chart is blank')!.click())
  await vi.waitFor(() => expect(buttonNamed('Priority: Low')).toBeDefined())

  await choose('Priority: Low', 'High')

  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toBe('Couldn’t set the priority: The report is gone.'))
  expect(buttonNamed('Priority: Low')).toBeDefined()
})

it.each([
  ['names the priority of a report an admin gave one', 'high', true],
  ['names no priority on a report no admin gave one', undefined, false],
] as const)('%s, in the list', async (_case, priority, named) => {
  await act(async () => root.render(<Harness admin={fakeAdmin(priority).admin} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())
  expect(container.querySelector('[data-report-id="r-1"]')!.textContent!.includes('High priority')).toBe(named)
  expect(container.querySelector('[data-report-id="r-1"]')!.textContent!.includes('priority')).toBe(named)
})

it('offers to find a reporter whose id the report could not keep whole, in place of opening an account by it', async () => {
  const wayOut = (name: string) => [...container.querySelectorAll('a, button')].find((element) => element.textContent === name)
  const show = (admin: AdminCapability, find: () => void) => act(async () => root.render(
    <AdminCapabilityProvider admin={admin}>
      <AdminReportSettings reportId="r-1" onOpenReport={() => {}} onInspect={() => {}} onFindAccount={find} findAccountHref="/admin?section=directory" />
    </AdminCapabilityProvider>,
  ))
  const { admin } = fakeAdmin()
  const find = vi.fn<() => void>()
  await show(admin, find)
  await vi.waitFor(() => expect(wayOut('Open account')).toBeDefined())
  expect(wayOut('Find account')).toBeUndefined()

  // As a report keeps an id longer than it has room for: its start, a mark and a digest of the whole.
  const cut = `${'r'.repeat(234)}…#0123456789abcdef0123`
  expect(cut).toHaveLength(256)
  await act(async () => root.unmount())
  root = createRoot(container)
  await show({ ...admin, getFeedbackReport: async () => ({ ...REPORT, reporter: { id: cut, name: 'Rita' }, entries: [] }) } as unknown as AdminCapability, find)
  await vi.waitFor(() => expect(wayOut('Find account')).toBeDefined())
  expect(wayOut('Open account')).toBeUndefined()
  expect(container.textContent).toContain('this one opens no account')
  await act(async () => (wayOut('Find account') as HTMLElement).click())
  expect(find).toHaveBeenCalledTimes(1)
})

it('narrows the list to the reports no admin gave a priority, and loads it again once the open one is given one', async () => {
  const { admin, listFeedbackReports } = fakeAdmin()
  await act(async () => root.render(<Harness admin={admin} onAudit={() => {}} />))
  await vi.waitFor(() => expect(buttonNamed('The chart is blank')).toBeDefined())

  await choose('Priority: Any priority', 'No priority')
  await vi.waitFor(() => expect(buttonNamed('Priority: No priority')).toBeDefined())
  expect(listFeedbackReports).toHaveBeenLastCalledWith(expect.objectContaining({ unprioritized: true, priority: undefined }))
  const loads = listFeedbackReports.mock.calls.length

  await act(async () => buttonNamed('The chart is blank')!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('Where the reporter was'))
  await choose('Priority: No priority', 'Medium')
  await vi.waitFor(() => expect(buttonNamed('Priority: Medium')).toBeDefined())
  // The report left the filter: the list is the server's for it again.
  await vi.waitFor(() => expect(listFeedbackReports.mock.calls.length).toBe(loads + 1))

  await act(async () => buttonNamed('All reports')!.click())
  await vi.waitFor(() => expect(container.textContent).toContain('No feedback report matches these filters.'))
})
