import { describe, expect, it, vi } from 'vitest'
import { createIssueReportError, ISSUE_REPORT_ERROR_CODES, type OwnIssueReport } from '@gadgets/workshop-shared/api'
import type { ReportDraft } from '@/blocks/ReportIssueDialog'
import { fileIssueReport, type FilingApi } from './fileIssueReport'

const filed = { id: 'r-1' } as OwnIssueReport

// The API as the server answers it, with every call in order.
const fakeApi = () => {
  const calls: unknown[][] = []
  const workspace = {
    grantAdminAccess: vi.fn<(options?: { reportId?: string }) => Promise<never>>(async (options) => {
      calls.push(['grantAdminAccess', options])
      return {} as never
    }),
    [Symbol.dispose]: vi.fn<() => void>(() => { calls.push(['dispose']) }),
  }
  const api = {
    submitIssueReport: vi.fn<FilingApi['submitIssueReport']>(async (input) => {
      calls.push(['submit', input.context])
      return filed
    }),
    addIssueReportImage: vi.fn<FilingApi['addIssueReportImage']>(async (_id, _stream, byteLength) => {
      calls.push(['image', byteLength])
      return {} as never
    }),
    grantAccountAdminAccess: vi.fn<FilingApi['grantAccountAdminAccess']>(async (options) => {
      calls.push(['grantAccount', options])
      return {} as never
    }),
    openWorkspace: vi.fn<(id: string) => typeof workspace>((id) => {
      calls.push(['open', id])
      return workspace
    }),
  }
  return { api, workspace, calls }
}

const draft = (change: Partial<ReportDraft> = {}): ReportDraft => ({ text: 'The chart is blank.', priority: 'high', images: [], access: 'metadata', ...change })
const IN_WORKSPACE = { workspace: { id: 'ws-1', owned: true }, chatId: 4 }

describe('fileIssueReport', () => {
  it('files the report, then each image with its length, then the workspace’s grant on the workspace it opens', async () => {
    const { api, calls } = fakeApi()
    const images = [{ name: 'One', blob: new Blob(['ab']) }, { name: 'Two', blob: new Blob(['abc']) }]

    const result = await fileIssueReport(api, IN_WORKSPACE, draft({ images, access: 'workspace' }), 'v1')

    expect(result).toStrictEqual({ report: filed, failures: [] })
    expect(calls).toStrictEqual([
      ['submit', { workspaceId: 'ws-1', chatId: 4, appVersion: 'v1' }],
      ['image', 2], ['image', 3],
      ['open', 'ws-1'], ['grantAdminAccess', { reportId: 'r-1' }], ['dispose'],
    ])
  })

  it('gives the account-wide grant in the account, opening no workspace', async () => {
    const { api, calls } = fakeApi()
    await fileIssueReport(api, {}, draft({ access: 'account' }), undefined)
    expect(calls).toStrictEqual([['submit', {}], ['grantAccount', { reportId: 'r-1' }]])
  })

  it('keeps the report filed and says what did not go with it', async () => {
    const { api, workspace } = fakeApi()
    api.addIssueReportImage.mockRejectedValueOnce(new Error('Too large.'))
    workspace.grantAdminAccess.mockRejectedValueOnce(new Error('Content is off.'))

    const { failures } = await fileIssueReport(api, IN_WORKSPACE, draft({
      images: [{ name: 'One', blob: new Blob(['a']) }, { name: 'Two', blob: new Blob(['b']) }],
      access: 'workspace',
    }), undefined)

    expect(failures).toStrictEqual(['One: Too large.', 'Access to this workspace’s content: Content is off.'])
    expect(api.addIssueReportImage).toHaveBeenCalledTimes(2)
    expect(workspace[Symbol.dispose]).toHaveBeenCalledOnce()
  })

  it('files for the workspace alone when the chat it names is gone', async () => {
    const { api, calls } = fakeApi()
    api.submitIssueReport.mockRejectedValueOnce(createIssueReportError(ISSUE_REPORT_ERROR_CODES.contextNotFound))

    await fileIssueReport(api, IN_WORKSPACE, draft(), undefined)

    expect(calls).toStrictEqual([['submit', { workspaceId: 'ws-1' }]])
    expect(api.submitIssueReport).toHaveBeenCalledTimes(2)
  })

  it('rejects, sending nothing more, when the report is refused', async () => {
    const { api } = fakeApi()
    api.submitIssueReport.mockRejectedValue(new Error('Too many reports today.'))

    await expect(fileIssueReport(api, IN_WORKSPACE, draft({ images: [{ name: 'One', blob: new Blob(['a']) }] }), undefined))
      .rejects.toThrow('Too many reports today.')
    expect(api.submitIssueReport).toHaveBeenCalledOnce()
    expect(api.addIssueReportImage).not.toHaveBeenCalled()
  })
})
