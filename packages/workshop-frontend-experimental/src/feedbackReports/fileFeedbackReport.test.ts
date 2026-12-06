import { describe, expect, it, vi } from 'vitest'
import { createFeedbackReportError, FEEDBACK_REPORT_ERROR_CODES, type OwnFeedbackReport } from '@gadgets/workshop-shared/api'
import type { ReportAccessOffers, ReportDraft } from '@/blocks/ReportFeedbackDialog'
import { fileFeedbackReport, type FilingApi } from './fileFeedbackReport'

const filed = { id: 'r-1' } as OwnFeedbackReport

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
    submitFeedbackReport: vi.fn<FilingApi['submitFeedbackReport']>(async (input) => {
      calls.push(['submit', input.context])
      return filed
    }),
    addFeedbackReportImage: vi.fn<FilingApi['addFeedbackReportImage']>(async (_id, _stream, byteLength) => {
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

const draft = (change: Partial<ReportDraft> = {}): ReportDraft => ({ text: 'The chart is blank.', images: [], allWorkspaces: false, ...change })
const IN_WORKSPACE = { workspace: { id: 'ws-1', access: 'owner' as const }, chatId: 4 }

// What the dialog says of content in each place a report is filed from (see reportOffers()).
const NOTHING: ReportAccessOffers = { workspace: 'none', account: false }
const OUTSIDE: ReportAccessOffers = { workspace: 'none', account: true }
const OWNER: ReportAccessOffers = { workspace: 'given', account: true }
const EDITOR: ReportAccessOffers = { workspace: 'given', account: false }
const VIEWER: ReportAccessOffers = { workspace: 'unavailable', account: false }

const WORKSPACE_GRANT = [['open', 'ws-1'], ['grantAdminAccess', { reportId: 'r-1' }], ['dispose']]
const ACCOUNT_GRANT = [['grantAccount', { reportId: 'r-1' }]]

describe('fileFeedbackReport', () => {
  it('files the report, then each image with its length, then the workspace’s grant on the workspace it opens', async () => {
    const { api, calls } = fakeApi()
    const images = [{ name: 'One', blob: new Blob(['ab']) }, { name: 'Two', blob: new Blob(['abc']) }]

    const result = await fileFeedbackReport(api, IN_WORKSPACE, draft({ images }), OWNER, 'v1')

    expect(result).toStrictEqual({ report: filed, failures: [] })
    expect(calls).toStrictEqual([
      ['submit', { workspaceId: 'ws-1', chatId: 4, appVersion: 'v1' }],
      ['image', 2], ['image', 3],
      ...WORKSPACE_GRANT,
    ])
  })

  it.each([
    ['a deployment that lets no content be read gives none', NOTHING, false, []],
    ['a deployment that lets no content be read gives none, whatever was ticked', NOTHING, true, []],
    ['outside a workspace, unticked, gives none', OUTSIDE, false, []],
    ['outside a workspace, ticked, gives the account-wide grant', OUTSIDE, true, ACCOUNT_GRANT],
    ['the owner who chose the workspace gives its grant', OWNER, false, WORKSPACE_GRANT],
    ['the owner who chose all of theirs gives the account-wide grant alone, which covers the workspace', OWNER, true, ACCOUNT_GRANT],
    ['an editor gives the workspace’s grant', EDITOR, false, WORKSPACE_GRANT],
    ['an editor gives the workspace’s grant, whatever was ticked', EDITOR, true, WORKSPACE_GRANT],
    ['a viewer gives none', VIEWER, false, []],
  ])('%s', async (_case, access, allWorkspaces, grant) => {
    const { api, calls } = fakeApi()
    const context = access.workspace === 'none' ? {} : { workspace: { id: 'ws-1', access: 'owner' as const } }

    await fileFeedbackReport(api, context, draft({ allWorkspaces }), access, undefined)

    expect(calls.slice(1)).toStrictEqual(grant)
  })

  it('keeps the report filed and says what did not go with it', async () => {
    const { api, workspace } = fakeApi()
    api.addFeedbackReportImage.mockRejectedValueOnce(new Error('Too large.'))
    workspace.grantAdminAccess.mockRejectedValueOnce(new Error('Content is off.'))

    const { failures } = await fileFeedbackReport(api, IN_WORKSPACE, draft({
      images: [{ name: 'One', blob: new Blob(['a']) }, { name: 'Two', blob: new Blob(['b']) }],
    }), OWNER, undefined)

    expect(failures).toStrictEqual(['One: Too large.', 'Access to this workspace’s content: Content is off.'])
    expect(api.addFeedbackReportImage).toHaveBeenCalledTimes(2)
    expect(workspace[Symbol.dispose]).toHaveBeenCalledOnce()
  })

  it('says the account-wide grant did not go, with the report filed', async () => {
    const { api } = fakeApi()
    api.grantAccountAdminAccess.mockRejectedValueOnce(new Error('Content is off.'))

    const { report, failures } = await fileFeedbackReport(api, IN_WORKSPACE, draft({ allWorkspaces: true }), OWNER, undefined)

    expect(report).toBe(filed)
    expect(failures).toStrictEqual(['Access to the content of all your workspaces: Content is off.'])
  })

  it('files for the workspace alone when the chat it names is gone', async () => {
    const { api, calls } = fakeApi()
    api.submitFeedbackReport.mockRejectedValueOnce(createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.contextNotFound))

    await fileFeedbackReport(api, IN_WORKSPACE, draft(), NOTHING, undefined)

    expect(calls).toStrictEqual([['submit', { workspaceId: 'ws-1' }]])
    expect(api.submitFeedbackReport).toHaveBeenCalledTimes(2)
  })

  it('rejects, sending nothing more, when the report is refused', async () => {
    const { api } = fakeApi()
    api.submitFeedbackReport.mockRejectedValue(new Error('Too many reports today.'))

    await expect(fileFeedbackReport(api, IN_WORKSPACE, draft({ images: [{ name: 'One', blob: new Blob(['a']) }] }), OWNER, undefined))
      .rejects.toThrow('Too many reports today.')
    expect(api.submitFeedbackReport).toHaveBeenCalledOnce()
    expect(api.addFeedbackReportImage).not.toHaveBeenCalled()
    expect(api.openWorkspace).not.toHaveBeenCalled()
  })
})
