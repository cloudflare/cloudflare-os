// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AdminAccessGrant, OwnIssueReport, OwnIssueReportPage } from '@gadgets/workshop-shared/api'
import { IssueReportsContext } from './IssueReportsContext'
import { useMyIssues, type OpenedIssueReport } from './useMyIssues'

const fakeApi = () => ({
  listIssueReports: vi.fn<() => Promise<OwnIssueReportPage>>(async () => ({ reports: [] })),
  getAccountAdminGrant: vi.fn<() => Promise<AdminAccessGrant | null>>(),
  getIssueReport: vi.fn<(id: string) => Promise<OpenedIssueReport>>(),
  markIssueReportSeen: vi.fn<(id: string) => Promise<void>>(async () => {}),
})

const mocks = vi.hoisted(() => ({ api: undefined as unknown as ReturnType<typeof fakeApi> }))
mocks.api = fakeApi()

vi.mock('@/rpc/ApiContext', () => ({ useApi: () => ({ api: mocks.api }) }))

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
})

const renderHook = (reportId: string | undefined) => {
  const hook: { current?: ReturnType<typeof useMyIssues> } = {}
  const Probe = () => {
    hook.current = useMyIssues(reportId)
    return null
  }
  root ??= createRoot(document.body.appendChild(document.createElement('div')))
  const render = (reads = 0) => root!.render(
    <IssueReportsContext.Provider value={{ report: () => {}, openIssues: () => {}, count: { count: 0, reads, refresh: () => {} }, shown: true }}>
      <Probe />
    </IssueReportsContext.Provider>,
  )
  return { hook, render }
}

const REPORT: OwnIssueReport = {
  id: 'report-1', filedAt: new Date(), reporter: { id: 'profile-rita', name: 'Rita Reporter' },
  text: 'Chat stops', priority: 'medium', context: {}, status: 'new', images: [], unseen: false,
}

it('keeps an ended account-wide grant ended when a read begun before the end answers after it', async () => {
  let hook: ReturnType<typeof useMyIssues> | undefined
  const Probe = () => {
    hook = useMyIssues(undefined)
    return null
  }
  const render = (reads: number) => root!.render(
    <IssueReportsContext.Provider value={{ report: () => {}, openIssues: () => {}, count: { count: 0, reads, refresh: () => {} }, shown: true }}>
      <Probe />
    </IssueReportsContext.Provider>,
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
  const opened = (text: string): OpenedIssueReport => ({ ...REPORT, text, entries: [] })
  mocks.api.listIssueReports.mockResolvedValue({ reports: [REPORT] })
  mocks.api.getIssueReport.mockResolvedValue(opened('Chat stops'))
  mocks.api.getAccountAdminGrant.mockResolvedValue(GRANT)
  const { hook, render } = renderHook(REPORT.id)
  await act(async () => render())
  expect(hook.current!.open).toMatchObject({ report: { text: 'Chat stops' } })

  // The connection is replaced, and the new one's reads have not answered yet.
  const first = mocks.api
  const second = fakeApi()
  const list = Promise.withResolvers<OwnIssueReportPage>()
  const report = Promise.withResolvers<OpenedIssueReport>()
  second.listIssueReports.mockReturnValue(list.promise)
  second.getIssueReport.mockReturnValue(report.promise)
  second.getAccountAdminGrant.mockReturnValue(new Promise(() => {}))
  mocks.api = second
  await act(async () => render())

  expect(second.getIssueReport).toHaveBeenCalledWith(REPORT.id)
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
