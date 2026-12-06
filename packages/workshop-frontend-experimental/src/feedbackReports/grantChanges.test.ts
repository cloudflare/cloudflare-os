import { describe, expect, it, vi } from 'vitest'
import type { AdminAccessGrant, FeedbackReportGrant } from '@gadgets/workshop-shared/api'
import { changeGrant, type GrantApi } from './grantChanges'

const HOUR = 3_600_000

const stored = (change: Partial<AdminAccessGrant> = {}): AdminAccessGrant => ({
  id: 'grant-1', level: 'content', source: 'owner', scope: 'workspace',
  grantedBy: { id: 'rita', name: 'Rita' }, grantedAt: new Date(Date.now() - HOUR),
  expiresAt: new Date(Date.now() + 70 * HOUR), ...change,
})
const shown: FeedbackReportGrant = { id: 'grant-1', scope: 'workspace', expiresAt: new Date(Date.now() + 70 * HOUR) }
const REPORT = { id: 'r-1', workspaceId: 'ws-1' }

const fakeApi = (held: AdminAccessGrant | null) => {
  const workspace = {
    getAdminGrant: vi.fn<() => Promise<AdminAccessGrant | null>>(async () => held),
    grantAdminAccess: vi.fn<(options?: { reportId?: string }) => Promise<AdminAccessGrant>>(async () => stored()),
    revokeAdminAccess: vi.fn<() => Promise<void>>(async () => {}),
    [Symbol.dispose]: vi.fn<() => void>(),
  }
  const api = {
    grantAccountAdminAccess: vi.fn<GrantApi['grantAccountAdminAccess']>(async () => stored({ scope: 'account' })),
    revokeAccountAdminAccess: vi.fn<GrantApi['revokeAccountAdminAccess']>(async () => {}),
    openWorkspace: vi.fn<(id: string) => typeof workspace>(() => workspace),
  }
  return { api, workspace }
}

describe('a workspace’s grant', () => {
  it('renews the grant the workspace holds when it is the one shown, reading it first', async () => {
    const { api, workspace } = fakeApi(stored())
    await changeGrant(api, shown, 'renew', REPORT)
    expect(api.openWorkspace).toHaveBeenCalledWith('ws-1')
    expect(workspace.getAdminGrant).toHaveBeenCalledOnce()
    expect(workspace.grantAdminAccess.mock.calls).toEqual([[{ reportId: REPORT.id }]])
    expect(workspace[Symbol.dispose]).toHaveBeenCalledOnce()
  })

  it('ends it, which ends it on every report that shows it', async () => {
    const { api, workspace } = fakeApi(stored())
    await changeGrant(api, shown, 'end', REPORT)
    expect(workspace.revokeAdminAccess.mock.calls).toEqual([[]])
  })

  it.each(['renew', 'end'] as const)('changes nothing with %s when the workspace holds another grant', async (change) => {
    const { api, workspace } = fakeApi(stored({ id: 'grant-newer' }))
    await changeGrant(api, shown, change, REPORT)
    expect(workspace.grantAdminAccess).not.toHaveBeenCalled()
    expect(workspace.revokeAdminAccess).not.toHaveBeenCalled()
    expect(workspace[Symbol.dispose]).toHaveBeenCalledOnce()
  })

  it('sends the end again, and gives nothing, on Renew of a grant the copy missed the end of', async () => {
    const { api, workspace } = fakeApi(stored({ revokedAt: new Date(Date.now() - HOUR) }))
    await changeGrant(api, shown, 'renew', REPORT)
    expect(workspace.grantAdminAccess).not.toHaveBeenCalled()
    expect(workspace.revokeAdminAccess).toHaveBeenCalledOnce()
  })

  it('gives an ended one again with the report, reading nothing first', async () => {
    const { api, workspace } = fakeApi(null)
    await changeGrant(api, { ...shown, endedAt: new Date() }, 'give', REPORT)
    expect(workspace.getAdminGrant).not.toHaveBeenCalled()
    expect(workspace.grantAdminAccess.mock.calls).toEqual([[{ reportId: 'r-1' }]])
  })

  it('disposes the workspace when a call is refused', async () => {
    const { api, workspace } = fakeApi(stored())
    workspace.revokeAdminAccess.mockRejectedValue(new Error('Unavailable.'))
    await expect(changeGrant(api, shown, 'end', REPORT)).rejects.toThrow('Unavailable.')
    expect(workspace[Symbol.dispose]).toHaveBeenCalledOnce()
  })
})

describe('the account-wide grant', () => {
  const account: FeedbackReportGrant = { ...shown, scope: 'account' }

  it('is renewed, ended and given again in the account, opening no workspace', async () => {
    const { api } = fakeApi(null)
    await changeGrant(api, account, 'renew')
    await changeGrant(api, account, 'end')
    await changeGrant(api, account, 'give', REPORT)
    expect(api.grantAccountAdminAccess.mock.calls).toEqual([[undefined], [{ reportId: 'r-1' }]])
    expect(api.revokeAccountAdminAccess).toHaveBeenCalledOnce()
    expect(api.openWorkspace).not.toHaveBeenCalled()
  })
})
