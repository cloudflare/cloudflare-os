// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const count = vi.fn<() => Promise<number>>()
  const list = vi.fn<() => Promise<{ reports: unknown[] }>>()
  const submit = vi.fn<(input: unknown) => Promise<{ id: string }>>()
  return {
    serverConfig: undefined as unknown,
    reconnecting: false,
    flags: {} as Record<string, boolean>,
    count,
    list,
    submit,
    navigate: vi.fn<(to: unknown) => void>(),
    api: { getUnseenFeedbackReportCount: count, listFeedbackReports: list, submitFeedbackReport: submit },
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
  useRouter: () => ({ buildLocation: ({ search }: { search?: { report: string } }) => ({ href: search ? `/feedback?report=${search.report}` : '/feedback' }) }),
  useRouterState: () => false,
}))
// The dialog as what it is given, with its ways out and its Send.
vi.mock('@/blocks/ReportFeedbackDialog', () => ({
  ReportFeedbackDialog: (props: ReportFeedbackDialogProps) => props.open && (
    <section aria-label="Report feedback">
      <p data-testid="about">{props.about ?? 'general'}</p>
      <p data-testid="access">{JSON.stringify(props.access)}</p>
      <p data-testid="unseen">{props.unseen}</p>
      <p data-testid="recent">{JSON.stringify(props.recent ?? null)}</p>
      {props.onOpenFeedback && <a href={props.feedbackHref} onClick={(event) => { event.preventDefault(); props.onOpenFeedback?.() }}>Feedback</a>}
      {props.recent?.state === 'listed' && props.recent.reports.map((report) => {
        const { hrefOf, onOpen } = props.recent as Extract<ReportFeedbackDialogProps['recent'], { state: 'listed' }>
        return <a key={report.id} href={hrefOf(report.id)} onClick={(event) => { event.preventDefault(); onOpen(report.id) }}>{report.text}</a>
      })}
      <button type="button" onClick={() => void props.onSubmit({ text: 'The chart is blank.', images: [], allWorkspaces: false })}>Send feedback</button>
    </section>
  ),
}))

import type { OwnFeedbackReport } from '@gadgets/workshop-shared/api'
import type { ReportFeedbackDialogProps } from '@/blocks/ReportFeedbackDialog'
import { useFeedbackReportCount, useFeedbackReportsShown, useReportFeedback } from './FeedbackReportsContext'
import { FeedbackReportsProvider } from './FeedbackReportsProvider'
import type { ReportFeedbackContext } from './reportContext'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// What the provider gives what is beneath it.
const Reader = () => {
  const shown = useFeedbackReportsShown()
  const { count } = useFeedbackReportCount()
  return <p>{shown ? `shown, ${count}` : `hidden, ${count}`}</p>
}

// What the user's own menu does with Feedback, from where it is.
const Opener = ({ context, onLeave }: { context: ReportFeedbackContext; onLeave?: () => void }) => {
  const reportFeedback = useReportFeedback()
  return <button type="button" onClick={() => reportFeedback(context, onLeave)}>Feedback</button>
}

const report = (id: string, fields: Partial<OwnFeedbackReport>): OwnFeedbackReport => ({
  id, text: id, status: 'new', filedAt: new Date(0), reporter: { id: 'rita', name: 'Rita' }, context: {}, images: [], unseen: false, ...fields,
})

const REPORTS = [
  report('mine', { context: { workspaceId: 'w1', chatId: 3 }, unseen: true }),
  report('other', { context: { workspaceId: 'w2' } }),
  report('home', { context: {} }),
  report('closed', { context: { workspaceId: 'w1' }, status: 'closed' }),
]

const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!
const dialog = () => host.querySelector('[aria-label="Report feedback"]')
const given = (what: 'about' | 'access' | 'unseen' | 'recent') => host.querySelector(`[data-testid="${what}"]`)!.textContent!
const recent = () => JSON.parse(given('recent'))
const link = (name: string) => [...host.querySelectorAll('a')].find((a) => a.textContent === name)!

const IN_PLANS: ReportFeedbackContext = { workspace: { id: 'w1', access: 'owner', title: 'Plans' }, chatId: 3 }

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  mocks.serverConfig = { feedbackReports: true }
  mocks.flags = {}
  mocks.count.mockReset().mockResolvedValue(2)
  mocks.list.mockReset().mockResolvedValue({ reports: REPORTS })
  mocks.submit.mockReset().mockResolvedValue({ id: 'r-9' })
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
  await act(async () => { root.render(<FeedbackReportsProvider><Reader /></FeedbackReportsProvider>) })
  await act(async () => { window.dispatchEvent(new Event('focus')) })
}

describe('FeedbackReportsProvider', () => {
  it('shows feedback reports and reads the count while the deployment and the flag both allow them', async () => {
    await render()
    expect(host.textContent).toBe('shown, 2')
    expect(mocks.count).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['the deployment takes none', () => { mocks.serverConfig = {} }],
    ['the user’s feedback-reports flag is off', () => { mocks.flags = { 'feedback-reports': false } }],
    ['the server config is still loading', () => { mocks.serverConfig = undefined }],
  ])('hides them, with no count and no read of it, while %s', async (_while, hide) => {
    hide()
    await render()
    expect(host.textContent).toBe('hidden, 0')
    expect(mocks.count).not.toHaveBeenCalled()
  })
})

// The provider with the user's own menu where `context` is, its Feedback pressed.
const open = async (context: ReportFeedbackContext, onLeave?: () => void) => {
  await act(async () => { root.render(<FeedbackReportsProvider><Opener context={context} onLeave={onLeave} /></FeedbackReportsProvider>) })
  await act(async () => { button('Feedback').click() })
}

// The connection replaced: the provider drawn again with a new session's API, whose list is `list`.
const reconnect = async (list: typeof mocks.list) => {
  const before = mocks.api
  mocks.api = { ...before, listFeedbackReports: list }
  try {
    await act(async () => { root.render(<FeedbackReportsProvider><Opener context={IN_PLANS} /></FeedbackReportsProvider>) })
  } finally {
    mocks.api = before
  }
}

describe('FeedbackReportsProvider, the Report feedback dialog', () => {
  it('opens the dialog from the user’s own menu, filed from where the menu is, with the count of unseen replies', async () => {
    mocks.serverConfig = { feedbackReports: true, adminContentGrants: true }
    await open(IN_PLANS)

    expect(dialog()).not.toBeNull()
    expect(given('about')).toBe('Plans, its open chat')
    expect(given('unseen')).toBe('2')
    expect(JSON.parse(given('access'))).toStrictEqual({ workspace: 'given', account: true })
    expect(link('Feedback').getAttribute('href')).toBe('/feedback')
  })

  it('opened in a workspace, reads the list once and gives its reports as pills, closed ones included', async () => {
    await open(IN_PLANS)

    expect(mocks.list).toHaveBeenCalledOnce()
    expect(mocks.list).toHaveBeenCalledWith()
    expect(recent().state).toBe('listed')
    expect(recent().reports.map(({ id }: { id: string }) => id)).toEqual(['mine', 'closed'])
    expect(link('mine').getAttribute('href')).toBe('/feedback?report=mine')
  })

  it('opened outside a workspace, reads nothing and has no pills', async () => {
    await open({})

    expect(dialog()).not.toBeNull()
    expect(given('about')).toBe('general')
    expect(mocks.list).not.toHaveBeenCalled()
    expect(recent()).toBeNull()
  })

  it('reads nothing for the pills while feedback reports are hidden', async () => {
    mocks.flags = { 'feedback-reports': false }
    await open(IN_PLANS)

    expect(mocks.list).not.toHaveBeenCalled()
  })

  it('says only that the read failed, and files the report all the same', async () => {
    mocks.list.mockRejectedValueOnce(new Error('Unavailable'))
    await open(IN_PLANS)
    expect(recent()).toStrictEqual({ state: 'failed' })

    await act(async () => { button('Send feedback').click() })

    expect(mocks.submit).toHaveBeenCalledWith({ text: 'The chart is blank.', context: { workspaceId: 'w1', chatId: 3 } })
    expect(mocks.list).toHaveBeenCalledOnce()
  })

  it('files the report while the pills are still read', async () => {
    mocks.list.mockReturnValue(new Promise(() => {}))
    await open(IN_PLANS)
    expect(recent()).toStrictEqual({ state: 'loading' })

    await act(async () => { button('Send feedback').click() })

    expect(mocks.submit).toHaveBeenCalledOnce()
  })

  it('reads again over a connection that replaced the one whose read failed', async () => {
    mocks.list.mockRejectedValueOnce(new Error('The connection was lost.'))
    await open(IN_PLANS)
    expect(recent().state).toBe('failed')

    const list = vi.fn<() => Promise<{ reports: unknown[] }>>().mockResolvedValue({ reports: REPORTS })
    await reconnect(list)

    expect(mocks.list).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledOnce()
    expect(recent().reports.map(({ id }: { id: string }) => id)).toEqual(['mine', 'closed'])
  })

  it('keeps the pills it read over a connection that is replaced, reading nothing again', async () => {
    await open(IN_PLANS)
    const list = vi.fn<() => Promise<{ reports: unknown[] }>>().mockRejectedValue(new Error('Unavailable'))
    await reconnect(list)

    expect(list).not.toHaveBeenCalled()
    expect(recent().reports.map(({ id }: { id: string }) => id)).toEqual(['mine', 'closed'])
  })

  it('opened while the connection is replaced, reads nothing and holds the pills’ place, then reads ' +
      'once over the new one', async () => {
    mocks.reconnecting = true
    await open(IN_PLANS)
    expect(mocks.list).not.toHaveBeenCalled()
    expect(recent()).toStrictEqual({ state: 'loading' })

    const list = vi.fn<() => Promise<{ reports: unknown[] }>>().mockResolvedValue({ reports: REPORTS })
    mocks.reconnecting = false
    await reconnect(list)

    expect(mocks.list).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledOnce()
    expect(recent().reports.map(({ id }: { id: string }) => id)).toEqual(['mine', 'closed'])
  })

  it('never shows one request’s reports in the next', async () => {
    const first = Promise.withResolvers<{ reports: unknown[] }>()
    mocks.list.mockReturnValueOnce(first.promise)
    await open(IN_PLANS)
    mocks.list.mockResolvedValue({ reports: [report('other', { context: { workspaceId: 'w2' } })] })
    await open({ workspace: { id: 'w2', access: 'view', title: 'Notes' } })

    await act(async () => { first.resolve({ reports: REPORTS }) })

    expect(recent().reports.map(({ id }: { id: string }) => id)).toEqual(['other'])
  })

  it('calls what opened it to leave only as it goes to the Feedback page, from its link or a pill', async () => {
    const onLeave = vi.fn<() => void>()
    await open(IN_PLANS, onLeave)
    expect(onLeave).not.toHaveBeenCalled()

    await act(async () => { link('Feedback').click() })
    expect(onLeave).toHaveBeenCalledOnce()
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/feedback', search: {} })

    await act(async () => { link('mine').click() })
    expect(onLeave).toHaveBeenCalledTimes(2)
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/feedback', search: { report: 'mine' } })
  })
})
