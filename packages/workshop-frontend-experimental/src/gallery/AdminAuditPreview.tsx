import { useState } from 'react'
import { ADMIN_ACCESS_ERROR_CODES, type AdminAuditRecord, type AdminContentRequest, type AdminSettingsView } from '@gadgets/workshop-shared/api'
import { Button } from '@gadgets/ui'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { AdminAuditSettings } from '@/settings/admin/AdminAuditSettings'
import type { AuditFilter } from '@/settings/admin/audit/auditFilter'
import { AdminCapabilityProvider } from '@/settings/admin/AdminContext'
import { never, PREVIEW_ADMIN_SETTINGS, previewAdmin, previewDelay } from './adminPreview'
import { Section } from './Section'

const at = (hoursAgo: number) => new Date(Date.UTC(2026, 10, 17, 12) - hoursAgo * 3_600_000)

// The admin the part is shown to.
const SESSION: ApiSession = {
  api: {} as ApiSession['api'],
  user: { type: 'user', id: 'ada', name: 'Ada Lovelace' },
  userChanged: () => {},
  reconnecting: false,
}

// Two requests to read a workspace's content, pending: one another admin filed, and one of the
// admin's own, which they withdraw rather than deny. A super admin may approve either.
const REQUESTS: AdminContentRequest[] = [
  {
    id: 'req-roadmap', workspaceId: 'ws-roadmap', workspaceTitle: 'Roadmap', workspaceOwner: 'margaret', reason: 'Their export keeps failing',
    requestedBy: 'grace', via: 'cli', requestedAt: at(0.5), expiresAt: at(-23.5), state: 'pending',
  },
  {
    id: 'req-notes', workspaceId: 'ws-notes', workspaceTitle: 'Meeting notes', workspaceOwner: 'linus', reason: 'A chat won’t load',
    requestedBy: 'ada', via: 'api', requestedAt: at(0.75), expiresAt: at(-23.25), state: 'pending',
  },
]

const requestRecord = ({ id, workspaceId, workspaceTitle, workspaceOwner, reason, requestedBy, via, requestedAt }: AdminContentRequest): AdminAuditRecord => ({
  kind: 'grant', at: requestedAt, admin: requestedBy, sessionId: 's5', via, workspaceId, workspaceTitle, workspaceOwner, reason,
  method: 'requestContentAccess', requestId: id, requestedBy,
})

const RECORDS: AdminAuditRecord[] = [
  ...REQUESTS.map(requestRecord),
  // A write an agent asked for through the admin connection, which a person approved.
  {
    kind: 'write', at: at(1.5), admin: 'ada', sessionId: 's6', via: 'gatekeeper', workspaceId: 'ws-roadmap', workspaceOwner: 'margaret',
    workspaceTitle: 'Roadmap', method: 'stopAgent', args: { chatId: 4 }, reason: 'Its agent loops on one tool call', agent: { workspaceId: 'ws-triage' },
  },
  {
    kind: 'workspace', at: at(2), admin: 'grace', sessionId: 's2', via: 'cli', workspaceId: 'ws-quarterly', workspaceOwner: 'linus',
    workspaceTitle: 'Quarterly report', method: 'getChat', args: { chatId: 3 }, reason: 'Their agent stopped answering',
    requested: 'content', access: 'content', exposed: 'content', grantId: 'grant-7f3a',
  },
  {
    kind: 'setting', at: at(1), admin: 'ada', sessionId: 's1', via: 'api', method: 'setInstanceInstructions',
    changes: [{ setting: 'instanceInstructions', before: 'ACME Corp is a logistics company.', after: 'ACME Corp is a logistics company. Prefer metric units.\n'.repeat(9), excerpt: { offset: 0, beforeLength: 34, afterLength: 495 } }],
  },
  {
    kind: 'workspace', at: at(3), admin: 'grace', sessionId: 's2', via: 'cli', workspaceId: 'ws-quarterly', workspaceOwner: 'linus',
    workspaceTitle: 'Quarterly report', method: 'describe', args: { depth: 2 }, reason: 'Their agent stopped answering', requested: 'metadata', access: 'metadata', exposed: 'metadata',
  },
  {
    kind: 'user', at: at(5), admin: 'grace', sessionId: 's2', via: 'cli', userId: 'margaret', method: 'inspectUser', args: {},
    reason: 'Can’t sign in', access: 'off', refused: ADMIN_ACCESS_ERROR_CODES.accessOff,
  },
  {
    kind: 'setting', at: at(26), admin: 'ada', sessionId: 's3', via: 'api', method: 'setGatewayModelSettings',
    changes: [{ setting: 'gatewayModels', key: 'anthropic/claude-sonnet', before: '{"reasoning":"low"}', after: '{"reasoning":"high","contextWindow":200000}' }],
  },
  {
    kind: 'setting', at: at(50), admin: 'an-admin-with-a-name-long-enough-that-it-has-to-wrap@example.com', sessionId: 's4', via: 'api', method: 'setSiteName',
    changes: [{ setting: 'siteName', before: '', after: 'ACME Workshop' }],
  },
]

const STATES = {
  ready: 'With records, at Content',
  regular: 'Not a super admin',
  empty: 'With none',
  older: 'Older backend',
  limited: 'Held down by the maximum',
  loading: 'Loading',
  failed: 'Couldn’t load',
} as const
type State = keyof typeof STATES

const settingsOf = (state: State): AdminSettingsView => {
  if (state === 'older') {
    // As a backend older than the audit log sends it: neither of its settings.
    const { adminWorkspaceAccess: _access, adminAuditRetentionDays: _retention, ...older } = PREVIEW_ADMIN_SETTINGS
    return older as AdminSettingsView
  }
  if (state === 'limited') {
    return { ...PREVIEW_ADMIN_SETTINGS, adminWorkspaceAccess: { effective: 'off', chosen: 'metadata', max: 'off' }, adminAuditRetentionDays: { effective: 120, chosen: 30, min: 120 } }
  }
  if (state === 'ready' || state === 'regular') {
    return { ...PREVIEW_ADMIN_SETTINGS, adminWorkspaceAccess: { effective: 'content', chosen: 'content', max: 'content' }, superAdmin: state === 'ready' }
  }
  return PREVIEW_ADMIN_SETTINGS
}

/**
 * A fake deployment for one state, which keeps what is changed in it, and narrows and pages its
 * records as the server would, two to a page.
 */
export const auditPreviewAdmin = (state: State) => {
  let settings = settingsOf(state)
  let records = state === 'empty' ? [] : RECORDS
  const pending = new Map(REQUESTS.map((request) => [request.id, request]))
  // A decision's own record, at the top of the log, as the server keeps it.
  const resolve = (id: string, method: 'approveContentAccess' | 'denyContentAccess') => {
    const request = pending.get(id)
    if (!request) throw new Error('This request is no longer pending.')
    pending.delete(id)
    const { workspaceId, workspaceTitle, workspaceOwner, reason, requestedBy } = request
    records = [{ kind: 'grant', at: new Date(), admin: 'ada', sessionId: 's1', via: 'api', workspaceId, workspaceTitle, workspaceOwner, reason, method, requestId: id, requestedBy, ...(method === 'approveContentAccess' && { grantId: `grant-${id}` }) }, ...records]
    return request
  }
  return previewAdmin({
    getSettings: async () => {
      if (state === 'loading') return never()
      await previewDelay()
      if (state === 'failed') throw new Error('The deployment didn’t answer.')
      return settings
    },
    getAdminAuditStats: async () => {
      await previewDelay()
      return {
        days: 7,
        totalEvents: records.length,
        writes: 0,
        contentReads: records.filter((record) => record.kind === 'workspace' && record.exposed === 'content').length,
        byDay: ['2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17'].map((day, index) => ({ day, count: state === 'empty' ? 0 : [0, 0, 0, 1, 1, 0, 3][index] })),
        topAdmins: state === 'empty' ? [] : [{ admin: 'ada', count: 3 }, { admin: 'grace', count: 2 }],
      }
    },
    listAdminAudit: async (query = {}) => {
      await previewDelay()
      const matching = records.filter((record) =>
        (!query.admin || record.admin === query.admin)
        && (!query.method || record.method === query.method)
        && (!query.kind || record.kind === query.kind)
        && (!query.workspace || ((record.kind === 'workspace' || record.kind === 'grant') && record.workspaceId === query.workspace))
        && (!query.owner || (record.kind === 'user' ? record.userId : record.kind === 'workspace' || record.kind === 'grant' ? record.workspaceOwner : undefined) === query.owner)
        && (!query.exposed || (record.kind === 'workspace' ? record.exposed === query.exposed : record.kind === 'user' && query.exposed === 'metadata'))
        && (!query.pending || (record.kind === 'grant' && record.method === 'requestContentAccess' && pending.has(record.requestId))))
      const from = Number(query.cursor ?? 0)
      return { records: matching.slice(from, from + 2), nextCursor: from + 2 < matching.length ? String(from + 2) : undefined }
    },
    listContentAccessRequests: async (query = {}) => {
      await previewDelay()
      return [...pending.values()].filter((request) => !query.ids || query.ids.includes(request.id))
    },
    approveContentAccess: async (id) => {
      await previewDelay()
      return { ...resolve(id, 'approveContentAccess'), state: 'approved', resolvedBy: 'ada', resolvedAt: new Date(), grantId: `grant-${id}` }
    },
    denyContentAccess: async (id) => {
      await previewDelay()
      resolve(id, 'denyContentAccess')
    },
    setAdminWorkspaceAccess: async (level) => {
      await previewDelay()
      settings = { ...settings, adminWorkspaceAccess: { ...settings.adminWorkspaceAccess, chosen: level, effective: level } }
    },
    setAdminAuditRetentionDays: async (days) => {
      await previewDelay()
      settings = { ...settings, adminAuditRetentionDays: { ...settings.adminAuditRetentionDays, chosen: days, effective: Math.max(days, settings.adminAuditRetentionDays.min) } }
    },
  })
}

/** The deployment's Audit part, over a fake deployment, in each of its states. */
export const AdminAuditPreview = () => {
  const [state, setState] = useState<State>('ready')
  // The address's, in the app.
  const [filter, setFilter] = useState<AuditFilter>({})
  return (
    <Section title="AdminAuditSettings (an admin’s Audit part: what admins did this week, a most active admin narrowing the log to them; the log two to a page, narrowed by its filter menu or from a record’s details, each record opening to them: setting changes with a long value cut to six lines and JSON laid out, a call into a workspace, a content read under a grant, and a refused one into an account; two pending requests to read a workspace’s content, each for a super admin to approve, another admin’s to deny and one’s own to withdraw, and Pending requests only in the filter menu; the same for an admin who is not a super admin, offered no Approve; inspection access and how long records are kept, 50 days refused; with no records; a backend older than the audit log; access held down by the deployment’s maximum and a retention under its minimum; while it loads; and when it could not be read)">
      <div className="flex w-full flex-col gap-3">
        <div className="flex flex-wrap gap-1.5">
          {Object.entries(STATES).map(([key, label]) => (
            <Button key={key} variant={key === state ? 'primary' : 'secondary'} onClick={() => { setState(key as State); setFilter({}) }}>{label}</Button>
          ))}
        </div>
        <div className="flex w-full max-w-3xl flex-col gap-12 rounded-3xl bg-kumo-base py-6 ring-1 ring-kumo-line">
          {/* A deployment of its own for each state, as the part reads it once. */}
          <ApiContext value={SESSION}>
            <AdminCapabilityProvider key={state} admin={auditPreviewAdmin(state)}>
              <AdminAuditSettings filter={filter} onFilterChange={setFilter} />
            </AdminCapabilityProvider>
          </ApiContext>
        </div>
      </div>
    </Section>
  )
}
