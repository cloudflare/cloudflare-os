// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const count = vi.fn<() => Promise<number>>()
  const list = vi.fn<() => Promise<{ reports: unknown[] }>>()
  return {
    serverConfig: undefined as unknown,
    reconnecting: false,
    flags: {} as Record<string, boolean>,
    count,
    list,
    navigate: vi.fn<(to: unknown) => void>(),
    api: { getUnseenIssueReportCount: count, listIssueReports: list },
  }
})

vi.mock('@/rpc/ApiContext', () => ({
  useApi: () => ({ api: mocks.api, reconnecting: mocks.reconnecting }),
}))
vi.mock('@/rpc/serverConfig', () => ({ useServerConfig: () => mocks.serverConfig }))
// Each flag by its name: on unless a test turns it off.
vi.mock('@/rpc/FeatureFlagsContext', () => ({
  useUiFeatureFlag: (name: string) => ({ enabled: mocks.flags[name] ?? true, loading: false }),
}))
vi.mock('@/rpc/ConnectionNoticeContext', () => ({ useConnectionNotice: () => undefined }))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useRouter: () => ({ buildLocation: ({ search }: { search?: { report: string } }) => ({ href: search ? `/issues?report=${search.report}` : '/issues' }) }),
  useRouterState: () => false,
}))
// The surface the panel and the dialog are pages of: what it holds while open, and done closing
// once it has rendered closed.
vi.mock('@gadgets/ui', async () => {
  const { useEffect } = await import('react')
  const Dialog = ({ open, onOpenChangeComplete, page, children }: {
    open: boolean
    onOpenChangeComplete?: (open: boolean) => void
    page?: { key: string }
    children: ReactNode
  }) => {
    useEffect(() => { if (!open) onOpenChangeComplete?.(false) }, [open, onOpenChangeComplete])
    return open && <div data-page={page?.key}>{children}</div>
  }
  return { Dialog }
})
// The panel as what it is given, and its buttons.
vi.mock('@/blocks/IssuesPanel', () => ({
  IssuesPanel: (props: IssuesPanelProps) => (
    <section aria-label="Issues">
      <button type="button" onClick={props.onReport}>{props.about === undefined ? 'Report issue' : `Report an issue with ${props.about}`}</button>
      <p data-testid="issues">{JSON.stringify(props.issues ?? null)}</p>
      {props.issues?.state === 'failed' && <button type="button" onClick={props.issues.onRetry}>Try again</button>}
      {props.issues?.state === 'listed' && props.issues.reports.map((report) => (
        <a key={report.id} href={props.issueHref(report.id)} onClick={(event) => { event.preventDefault(); props.onOpenIssue(report.id) }}>{report.text}</a>
      ))}
    </section>
  ),
}))
vi.mock('@/blocks/ReportIssueDialog', () => ({
  ReportIssueDialog: ({ about }: { about?: string }) => <section aria-label="Report issue">{about ?? 'general'}</section>,
}))

import type { OwnIssueReport } from '@gadgets/workshop-shared/api'
import type { IssuesPanelProps } from '@/blocks/IssuesPanel'
import { useIssueReportCount, useIssueReportsShown, useOpenIssues } from './IssueReportsContext'
import { IssueReportsProvider } from './IssueReportsProvider'
import type { ReportIssueContext } from './reportContext'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// What the provider gives what is beneath it.
const Reader = () => {
  const shown = useIssueReportsShown()
  const { count } = useIssueReportCount()
  return <p>{shown ? `shown, ${count}` : `hidden, ${count}`}</p>
}

// What the user's own menu does with Issues, from where it is.
const Opener = ({ context, onLeave }: { context: ReportIssueContext; onLeave?: () => void }) => {
  const openIssues = useOpenIssues()
  return <button type="button" onClick={() => openIssues(context, onLeave)}>Issues</button>
}

const report = (id: string, fields: Partial<OwnIssueReport>): OwnIssueReport => ({
  id, text: id, priority: 'medium', status: 'new', filedAt: new Date(0), reporter: { id: 'rita', name: 'Rita' }, context: {}, images: [], unseen: false, ...fields,
})

const REPORTS = [
  report('mine', { context: { workspaceId: 'w1', chatId: 3 }, unseen: true }),
  report('other', { context: { workspaceId: 'w2' } }),
  report('home', { context: {} }),
  report('closed', { context: { workspaceId: 'w1' }, status: 'closed' }),
]

const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!
const panel = () => host.querySelector('[aria-label="Issues"]')
const issues = () => JSON.parse(host.querySelector('[data-testid="issues"]')!.textContent!)

const IN_PLANS: ReportIssueContext = { workspace: { id: 'w1', owned: true, title: 'Plans' }, chatId: 3 }

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  mocks.serverConfig = { issueReports: true }
  mocks.flags = {}
  mocks.count.mockReset().mockResolvedValue(2)
  mocks.list.mockReset().mockResolvedValue({ reports: REPORTS })
  mocks.navigate.mockReset()
  mocks.reconnecting = false
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const render = async () => {
  await act(async () => { root.render(<IssueReportsProvider><Reader /></IssueReportsProvider>) })
  await act(async () => { window.dispatchEvent(new Event('focus')) })
}

describe('IssueReportsProvider', () => {
  it('shows issue reports and reads the count while the deployment and the flag both allow them', async () => {
    await render()
    expect(host.textContent).toBe('shown, 2')
    expect(mocks.count).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['the deployment takes none', () => { mocks.serverConfig = {} }],
    ['the user’s issue-reports flag is off', () => { mocks.flags = { 'issue-reports': false } }],
    ['the server config is still loading', () => { mocks.serverConfig = undefined }],
  ])('hides them, with no count and no read of it, while %s', async (_while, hide) => {
    hide()
    await render()
    expect(host.textContent).toBe('hidden, 0')
    expect(mocks.count).not.toHaveBeenCalled()
  })
})

// The provider with the user's own menu where `context` is, its Issues pressed.
const open = async (context: ReportIssueContext, onLeave?: () => void) => {
  await act(async () => { root.render(<IssueReportsProvider><Opener context={context} onLeave={onLeave} /></IssueReportsProvider>) })
  await act(async () => { button('Issues').click() })
}

describe('IssueReportsProvider, the Issues panel', () => {

  it('opened in a workspace, reads the list once and shows only its reports that are not closed', async () => {
    await open(IN_PLANS)

    expect(mocks.list).toHaveBeenCalledOnce()
    expect(issues().state).toBe('listed')
    expect(issues().reports.map(({ id }: { id: string }) => id)).toEqual(['mine'])
    expect(button('Report an issue with Plans')).toBeDefined()
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/issues?report=mine')
  })

  it('opened outside a workspace, reads nothing and lists nothing', async () => {
    await open({})

    expect(panel()).not.toBeNull()
    expect(mocks.list).not.toHaveBeenCalled()
    expect(issues()).toBeNull()
    expect(button('Report issue')).toBeDefined()
  })

  it('drops an open panel once issue reports are hidden, reading nothing more, and opens it ' +
      'again only from the menu', async () => {
    mocks.list.mockReturnValue(new Promise(() => {}))
    await open(IN_PLANS)
    expect(panel()).not.toBeNull()
    expect(mocks.list).toHaveBeenCalledOnce()

    mocks.flags = { 'issue-reports': false }
    await act(async () => { root.render(<IssueReportsProvider><Opener context={IN_PLANS} /></IssueReportsProvider>) })
    expect(panel()).toBeNull()
    // A new connection reads nothing for it.
    const before = mocks.api
    mocks.api = { getUnseenIssueReportCount: mocks.count, listIssueReports: mocks.list }
    await act(async () => { root.render(<IssueReportsProvider><Opener context={IN_PLANS} /></IssueReportsProvider>) })
    mocks.api = before

    mocks.flags = {}
    await act(async () => { root.render(<IssueReportsProvider><Opener context={IN_PLANS} /></IssueReportsProvider>) })
    expect(panel()).toBeNull()
    expect(mocks.list).toHaveBeenCalledOnce()
  })

  it('opens nothing and reads nothing while issue reports are hidden', async () => {
    mocks.flags = { 'issue-reports': false }
    await open(IN_PLANS)

    expect(panel()).toBeNull()
    expect(mocks.list).not.toHaveBeenCalled()
  })

  it('says why the list failed, and reads it again on Try again', async () => {
    mocks.list.mockRejectedValueOnce(new Error('Unavailable'))
    await open(IN_PLANS)

    expect(issues()).toMatchObject({ state: 'failed', problem: 'Couldn’t load your issue reports: Unavailable' })
    await act(async () => { button('Try again').click() })

    expect(mocks.list).toHaveBeenCalledTimes(2)
    expect(issues().reports.map(({ id }: { id: string }) => id)).toEqual(['mine'])
  })

  it('reads again over a connection that replaced the one whose read failed, without Try again', async () => {
    mocks.list.mockRejectedValueOnce(new Error('The connection was lost.'))
    await open(IN_PLANS)
    expect(issues().state).toBe('failed')

    // The connection is replaced: the provider is drawn again with the new session's API.
    const list = vi.fn<() => Promise<{ reports: unknown[] }>>().mockResolvedValue({ reports: REPORTS })
    const before = mocks.api
    mocks.api = { getUnseenIssueReportCount: mocks.count, listIssueReports: list }
    try {
      await act(async () => { root.render(<IssueReportsProvider><Opener context={IN_PLANS} /></IssueReportsProvider>) })
    } finally {
      mocks.api = before
    }

    expect(mocks.list).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledOnce()
    expect(issues().reports.map(({ id }: { id: string }) => id)).toEqual(['mine'])
  })

  it('opened while the connection is replaced, reads nothing and says it is loading, then reads ' +
      'once over the new one', async () => {
    mocks.reconnecting = true
    await open(IN_PLANS)
    expect(mocks.list).not.toHaveBeenCalled()
    expect(issues()).toStrictEqual({ state: 'loading' })

    const list = vi.fn<() => Promise<{ reports: unknown[] }>>().mockResolvedValue({ reports: REPORTS })
    const before = mocks.api
    mocks.api = { getUnseenIssueReportCount: mocks.count, listIssueReports: list }
    mocks.reconnecting = false
    try {
      await act(async () => { root.render(<IssueReportsProvider><Opener context={IN_PLANS} /></IssueReportsProvider>) })
    } finally {
      mocks.api = before
    }

    expect(mocks.list).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledOnce()
    expect(issues().reports.map(({ id }: { id: string }) => id)).toEqual(['mine'])
  })

  it('calls what opened it to leave only as it goes to the Issues page', async () => {
    const onLeave = vi.fn<() => void>()
    await open(IN_PLANS, onLeave)
    await act(async () => { button('Report an issue with Plans').click() })
    expect(onLeave).not.toHaveBeenCalled()

    await open(IN_PLANS, onLeave)
    await act(async () => { host.querySelector('a')!.click() })
    expect(onLeave).toHaveBeenCalledOnce()
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/issues', search: { report: 'mine' }, state: { fromIssuesPanel: true } })
  })

  it('goes on from Report to the Report issue dialog, filed from the same place, as its next page', async () => {
    await open(IN_PLANS)
    expect(host.querySelector('[data-page]')?.getAttribute('data-page')).toBe('issues')

    await act(async () => { button('Report an issue with Plans').click() })

    expect(panel()).toBeNull()
    expect(host.querySelector('[data-page]')?.getAttribute('data-page')).toBe('report')
    expect(host.querySelector('[aria-label="Report issue"]')?.textContent).toBe('Plans, its open chat')
  })

  it('goes to a report’s thread from its row, closing the panel', async () => {
    await open(IN_PLANS)
    await act(async () => { host.querySelector('a')!.click() })

    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/issues', search: { report: 'mine' }, state: { fromIssuesPanel: true } })
    expect(panel()).toBeNull()
  })
})
