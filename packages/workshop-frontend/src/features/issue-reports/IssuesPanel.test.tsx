// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedApi, OwnIssueReport, OwnIssueReportPage } from '@gadgets/workshop-shared/api'

const mocks = vi.hoisted(() => ({
  authenticatedApi: {} as unknown,
  openReport: vi.fn<(context: unknown, opener: HTMLElement | null) => void>(),
}))

vi.mock('../../AuthContext', () => ({
  useAuthenticatedApi: () => ({ authenticatedApi: mocks.authenticatedApi }),
}))
vi.mock('./ReportIssueHost', () => ({ useReportIssue: () => mocks.openReport }))
// A link as the address it goes to, its search folded in.
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, search, children, onClick }: {
    to: string
    search?: Record<string, string>
    children: ReactNode
    onClick?: (event: ReactMouseEvent) => void
  }) => (
    <a href={search ? `${to}?${new URLSearchParams(search)}` : to}
      onClick={(event) => { event.preventDefault(); onClick?.(event) }}>
      {children}
    </a>
  ),
}))

import { IssuesPanel } from './IssuesPanel'
import type { ReportIssueContext } from './ReportIssueHost'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

const report = (id: string, text: string, fields: Partial<OwnIssueReport>): OwnIssueReport => ({
  id,
  text,
  filedAt: new Date('2026-12-01T09:30:00Z'),
  reporter: { id: 'rita', name: 'Rita Reporter' },
  priority: 'medium',
  context: {},
  status: 'new',
  images: [],
  unseen: false,
  ...fields,
})

const REPORTS: OwnIssueReport[] = [
  report('r1', 'The chart is blank\nIt worked last week', { context: { workspaceId: 'w1', chatId: 4 }, status: 'answered', unseen: true }),
  report('r2', 'Export does nothing', { context: { workspaceId: 'w2' } }),
  report('r3', 'Sign-in typo', { context: {} }),
  report('r4', 'Old fixed thing', { context: { workspaceId: 'w1' }, status: 'closed' }),
  report('r5', 'Slow to open', { context: { workspaceId: 'w1' }, status: 'waitingOnReporter' }),
]

const IN_PLANS: ReportIssueContext = { workspace: { id: 'w1', owned: true, title: 'Plans' }, chatId: 4 }

let host: HTMLDivElement
let root: Root
let opener: HTMLButtonElement
const onClosed = vi.fn<() => void>()
const list = vi.fn<AuthenticatedApi['listIssueReports']>()

beforeEach(() => {
  list.mockReset().mockResolvedValue({ reports: REPORTS } satisfies OwnIssueReportPage)
  mocks.authenticatedApi = { listIssueReports: list }
  mocks.openReport.mockReset()
  onClosed.mockReset()
  opener = document.body.appendChild(document.createElement('button'))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  opener.remove()
  vi.restoreAllMocks()
})

const render = (context: ReportIssueContext) =>
  act(async () => { root.render(<IssuesPanel context={context} opener={opener} onClosed={onClosed} />) })

const dialog = () => {
  const element = document.body.querySelector<HTMLElement>('[role="dialog"]')
  if (element === null) throw new Error('no dialog')
  return element
}
const buttons = () => [...dialog().querySelectorAll('button')].map((element) =>
  element.getAttribute('aria-label') ?? element.textContent?.trim())
const button = (name: string) => {
  const found = [...dialog().querySelectorAll('button')]
    .find((element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === name)
  if (found === undefined) throw new Error(`no button "${name}"`)
  return found
}
const rows = () => [...dialog().querySelectorAll('li a')].map((link) => ({
  href: link.getAttribute('href'),
  text: link.textContent,
  unseen: link.querySelector('[aria-label="New reply"]') !== null,
}))
const link = (text: string) => [...dialog().querySelectorAll('a')].find((a) => a.textContent === text)!

describe('IssuesPanel, in a workspace', () => {
  it('lists only this workspace’s reports that are not closed, by their first line, unseen ones marked', async () => {
    await render(IN_PLANS)

    expect(list).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledWith()
    expect(dialog().textContent).toContain('Open issues about this workspace')
    expect(rows()).toEqual([
      { href: '/issues?report=r1', text: 'The chart is blankAnswered', unseen: true },
      { href: '/issues?report=r5', text: 'Slow to openWaiting on you', unseen: false },
    ])
  })

  it('names the workspace on Report, which closes the panel and opens the dialog with the context', async () => {
    await render(IN_PLANS)
    expect(buttons()).toContain('Report an issue with Plans')

    await act(async () => { button('Report an issue with Plans').click() })

    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
    expect(mocks.openReport.mock.calls).toEqual([[IN_PLANS, opener]])
  })

  it('says “this workspace” where the workspace has no title', async () => {
    await render({ workspace: { id: 'w1', owned: false } })
    expect(buttons()).toContain('Report an issue with this workspace')
  })

  it('opens a report’s thread from its row, closing the panel and giving the opener focus', async () => {
    await render(IN_PLANS)

    await act(async () => { link('Slow to openWaiting on you').click() })

    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
    expect(document.activeElement).toBe(opener)
    expect(mocks.openReport).not.toHaveBeenCalled()
  })

  it('stays open when a report is opened in another tab', async () => {
    await render(IN_PLANS)

    await act(async () => {
      link('Slow to openWaiting on you').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
    })
    await act(async () => {})

    expect(onClosed).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
  })

  it('leads to every report on the Issues page', async () => {
    await render(IN_PLANS)

    expect(link('See all issues').getAttribute('href')).toBe('/issues')
    await act(async () => { link('See all issues').click() })
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
  })

  it('lists nothing where no open report is about this workspace', async () => {
    list.mockResolvedValue({ reports: [REPORTS[1], REPORTS[3]] })
    await render(IN_PLANS)

    expect(rows()).toEqual([])
    expect(dialog().textContent).not.toContain('Open issues about this workspace')
    expect(dialog().querySelector('[role="alert"]')).toBeNull()
  })

  it('gives focus to the first report once Try again has read the list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    list.mockRejectedValueOnce(new Error('Unavailable'))
    await render(IN_PLANS)

    const tryAgain = button('Try again')
    tryAgain.focus()
    await act(async () => { tryAgain.click() })

    expect(document.activeElement).toBe(dialog().querySelector('section a'))
  })

  it('says why the list failed, and reads it again on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    list.mockRejectedValueOnce(new Error('Unavailable'))
    await render(IN_PLANS)

    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Unavailable')
    expect(rows()).toEqual([])

    await act(async () => { button('Try again').click() })

    expect(list).toHaveBeenCalledTimes(2)
    expect(dialog().querySelector('[role="alert"]')).toBeNull()
    expect(rows().map(({ href }) => href)).toEqual(['/issues?report=r1', '/issues?report=r5'])
  })
})

describe('IssuesPanel, when the session is replaced', () => {
  it('shows nothing the previous session read while the new one reads the list', async () => {
    await render(IN_PLANS)
    expect(rows()).toHaveLength(2)

    // Another account signs in: its read has not answered.
    mocks.authenticatedApi = { listIssueReports: vi.fn<AuthenticatedApi['listIssueReports']>(() => new Promise(() => {})) }
    await render(IN_PLANS)

    expect(rows()).toEqual([])
    expect(dialog().querySelector('[aria-label="Loading your open issues about this workspace"]')).not.toBeNull()
  })
})

describe('IssuesPanel, outside a workspace', () => {
  it('has the general Report issue, no list and no read', async () => {
    await render({})

    expect(list).not.toHaveBeenCalled()
    expect(buttons()).toContain('Report issue')
    expect(rows()).toEqual([])
    expect(dialog().textContent).not.toContain('Open issues about this workspace')
    expect(link('See all issues').getAttribute('href')).toBe('/issues')
  })

  it('opens the dialog for the home page on Report', async () => {
    await render({})

    await act(async () => { button('Report issue').click() })

    await vi.waitFor(() => expect(mocks.openReport.mock.calls).toEqual([[{}, opener]]))
  })
})
