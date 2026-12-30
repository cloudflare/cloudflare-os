// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AdminAccessGrant, OwnFeedbackReport, OwnFeedbackReportPage } from '@gadgets/workshop-shared/api'
import { FeedbackReportsContext } from './FeedbackReportsContext'
import { useMyFeedback, type OpenedFeedbackReport } from './useMyFeedback'

const fakeApi = () => ({
  listFeedbackReports: vi.fn<() => Promise<OwnFeedbackReportPage>>(async () => ({ reports: [] })),
  getAccountAdminGrant: vi.fn<() => Promise<AdminAccessGrant | null>>(),
  getFeedbackReport: vi.fn<(id: string) => Promise<OpenedFeedbackReport>>(),
  markFeedbackReportSeen: vi.fn<(id: string) => Promise<void>>(async () => {}),
})

const mocks = vi.hoisted(() => ({ api: undefined as unknown as ReturnType<typeof fakeApi>, reconnecting: false }))
mocks.api = fakeApi()

vi.mock('@/rpc/ApiContext', () => ({ useApi: () => ({ api: mocks.api, reconnecting: mocks.reconnecting }) }))

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
testGlobal.IS_REACT_ACT_ENVIRONMENT = true

const GRANT: AdminAccessGrant = {
  id: 'grant-account', level: 'content', source: 'owner', scope: 'account',
  grantedBy: { id: 'profile-rita', name: 'Rita Reporter' },
  grantedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000),
}

let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  vi.clearAllMocks()
  mocks.api = fakeApi()
  mocks.reconnecting = false
})

const renderHook = (reportId: string | undefined) => {
  const hook: { current?: ReturnType<typeof useMyFeedback> } = {}
  const Probe = () => {
    hook.current = useMyFeedback(reportId)
    return null
  }
  root ??= createRoot(document.body.appendChild(document.createElement('div')))
  const render = (reads = 0) => root!.render(
    <FeedbackReportsContext.Provider value={{ report: () => {}, count: { count: 0, reads, refresh: () => {} }, shown: true }}>
      <Probe />
    </FeedbackReportsContext.Provider>,
  )
  return { hook, render }
}

const REPORT: OwnFeedbackReport = {
  id: 'report-1', filedAt: new Date(), reporter: { id: 'profile-rita', name: 'Rita Reporter' },
  text: 'Chat stops', context: {}, status: 'new', images: [], unseen: false,
}

it('keeps an ended account-wide grant ended when a read begun before the end answers after it', async () => {
  let hook: ReturnType<typeof useMyFeedback> | undefined
  const Probe = () => {
    hook = useMyFeedback(undefined)
    return null
  }
  const render = (reads: number) => root!.render(
    <FeedbackReportsContext.Provider value={{ report: () => {}, count: { count: 0, reads, refresh: () => {} }, shown: true }}>
      <Probe />
    </FeedbackReportsContext.Provider>,
  )
  mocks.api.getAccountAdminGrant.mockResolvedValueOnce(GRANT)
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => render(0))
  expect(hook!.accountGrant).toStrictEqual(GRANT)

  // The count is read again, and its read of the grant is slow to answer.
  const late = Promise.withResolvers<AdminAccessGrant | null>()
  mocks.api.getAccountAdminGrant.mockReturnValueOnce(late.promise)
  await act(async () => render(1))
  // Access is ended, and the read after it says so.
  mocks.api.getAccountAdminGrant.mockResolvedValueOnce(null)
  await act(async () => hook!.grantChanged())
  expect(hook!.accountGrant).toBeNull()

  await act(async () => late.resolve(GRANT))

  expect(hook!.accountGrant).toBeNull()
})

it('keeps the list and the open report up after a reconnect until the new session’s reads answer', async () => {
  const opened = (text: string): OpenedFeedbackReport => ({ ...REPORT, text, entries: [] })
  mocks.api.listFeedbackReports.mockResolvedValue({ reports: [REPORT] })
  mocks.api.getFeedbackReport.mockResolvedValue(opened('Chat stops'))
  mocks.api.getAccountAdminGrant.mockResolvedValue(GRANT)
  const { hook, render } = renderHook(REPORT.id)
  await act(async () => render())
  expect(hook.current!.open).toMatchObject({ report: { text: 'Chat stops' } })

  // The connection is replaced, and the new one's reads have not answered yet.
  const first = mocks.api
  const second = fakeApi()
  const list = Promise.withResolvers<OwnFeedbackReportPage>()
  const report = Promise.withResolvers<OpenedFeedbackReport>()
  second.listFeedbackReports.mockReturnValue(list.promise)
  second.getFeedbackReport.mockReturnValue(report.promise)
  second.getAccountAdminGrant.mockReturnValue(new Promise(() => {}))
  mocks.api = second
  await act(async () => render())

  expect(second.getFeedbackReport).toHaveBeenCalledWith(REPORT.id)
  expect(hook.current!.list).toMatchObject({ api: first, reports: [REPORT] })
  expect(hook.current!.open).toMatchObject({ api: first, report: { text: 'Chat stops' } })
  expect(hook.current!.accountGrant).toStrictEqual(GRANT)

  await act(async () => {
    list.resolve({ reports: [{ ...REPORT, text: 'Chat stops again' }] })
    report.resolve(opened('Chat stops again'))
  })

  expect(hook.current!.list).toMatchObject({ api: second, reports: [{ text: 'Chat stops again' }] })
  expect(hook.current!.open).toMatchObject({ api: second, report: { text: 'Chat stops again' } })
})

it('reads nothing over a lost connection, and reads again once the new one arrives', async () => {
  mocks.api.listFeedbackReports.mockResolvedValue({ reports: [REPORT] })
  mocks.api.getFeedbackReport.mockResolvedValue({ ...REPORT, entries: [] })
  mocks.api.getAccountAdminGrant.mockResolvedValue(GRANT)
  const { hook, render } = renderHook(REPORT.id)
  await act(async () => render())
  const first = mocks.api
  first.listFeedbackReports.mockClear()
  first.getFeedbackReport.mockClear()
  first.getAccountAdminGrant.mockClear()

  // The connection is lost, and the count is read again meanwhile.
  mocks.reconnecting = true
  await act(async () => render(1))

  expect(first.listFeedbackReports).not.toHaveBeenCalled()
  expect(first.getFeedbackReport).not.toHaveBeenCalled()
  expect(first.getAccountAdminGrant).not.toHaveBeenCalled()
  expect(hook.current!.list).toMatchObject({ api: first, reports: [REPORT] })

  const second = fakeApi()
  second.listFeedbackReports.mockResolvedValue({ reports: [REPORT] })
  second.getFeedbackReport.mockResolvedValue({ ...REPORT, entries: [] })
  second.getAccountAdminGrant.mockResolvedValue(GRANT)
  mocks.api = second
  mocks.reconnecting = false
  await act(async () => render(1))

  expect(second.listFeedbackReports).toHaveBeenCalledOnce()
  expect(second.getFeedbackReport).toHaveBeenCalledWith(REPORT.id)
  expect(second.getAccountAdminGrant).toHaveBeenCalledOnce()
  expect(hook.current!.list).toMatchObject({ api: second, reports: [REPORT] })
})
