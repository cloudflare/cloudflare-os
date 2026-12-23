import { useState } from 'react'
import type { AdminContentRequest } from '@gadgets/workshop-shared/api'
import { FeedbackReportsContext } from '@/feedbackReports/FeedbackReportsContext'
import { AppShell } from '@/layouts/AppShell'
import { NarrowShell } from '@/layouts/NarrowShell'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { AdminCapabilityProvider } from '@/settings/admin/AdminContext'
import { AdminPane } from '@/settings/admin/AdminPane'
import type { AdminSection } from '@/settings/admin/adminSections'
import { AdminSidebar } from '@/settings/admin/AdminSidebar'
import { AdminSummaryProvider } from '@/settings/admin/AdminSummary'
import type { AuditFilter } from '@/settings/admin/audit/auditFilter'
import type { DirectorySearch } from '@/settings/admin/directory/directorySearch'
import type { InspectTarget } from '@/settings/admin/directory/inspectTarget'
import { useNarrowScreen } from '@gadgets/ui'
import { areaDirectoryAdmin } from './adminAreaDirectory'
import { auditPreviewAdmin } from './AdminAuditPreview'
import { PREVIEW_FEATURED, PREVIEW_FORMATS, PREVIEW_OWN, useFakeFormats } from './AdminFormatsPreview'
import { modelsPreviewAdmin } from './AdminModelsPreview'
import { joinPreviewAdmins, previewAdmin } from './adminPreview'
import { FEEDBACK_SHOWN, reportsPreviewAdmin } from './AdminReportsPreview'
import { settingsPreviewAdmin } from './AdminSettingsPreview'
import { PREVIEW_UPDATE_AVAILABLE, useFakeUpdates } from './AdminUpdatesPreview'

/** What the admin area's address says: its part, and what that part's address says beside it. */
export type AdminAreaSearch = { section?: AdminSection; report?: string } & AuditFilter & DirectorySearch

export type AdminAreaPagesProps = {
  search: AdminAreaSearch
  /** Goes to another address of the area's, in the place of this one where `replace`. */
  onSearchChange: (search: AdminAreaSearch, replace?: boolean) => void
  /** Leaves the area, as its sidebar's way out does. */
  onClose: () => void
  /** An address of the area's, so that it can be opened in another tab. */
  href: (search: AdminAreaSearch) => string
}

// One of the deployment's admins, and a super admin, with what the parts ask the signed-in API for:
// whether they are an admin, and the blueprints that could be promoted to a format.
const SESSION: ApiSession = {
  api: { amIAdmin: async () => true, listFeaturedBlueprints: async () => PREVIEW_FEATURED, listOwnBlueprints: async () => PREVIEW_OWN } as unknown as ApiSession['api'],
  user: { type: 'user', id: 'ada', name: 'Ada Lovelace' },
  userChanged: () => {},
  reconnecting: false,
}

const targetSearch = (target: InspectTarget): AdminAreaSearch => ('user' in target ? { section: 'directory', user: target.user } : { section: 'directory', workspace: target.workspace })

/**
 * One fake deployment for the whole area, made of the parts' own (each keeps what is changed in
 * it): the settings are read from each, so that a part shows what its own fake holds, at the
 * level that lets a workspace's content be asked for and read, as a super admin, on a deployment
 * that lets admins change a workspace.
 */
const useAreaAdmin = () => {
  const formats = useFakeFormats(PREVIEW_FORMATS.filter(({ missing }) => !missing))
  const updates = useFakeUpdates(PREVIEW_UPDATE_AVAILABLE)
  const [admin] = useState(() => {
    const settings = settingsPreviewAdmin('ready')
    const models = modelsPreviewAdmin('ready')
    const audit = auditPreviewAdmin('ready')
    // The requests made from a workspace here, which wait beside the audit log's own.
    let made: AdminContentRequest[] = []
    const waits = ({ state }: AdminContentRequest) => state === 'pending'
    const directory = areaDirectoryAdmin({
      add: (request) => {
        made = [request, ...made]
      },
      pending: (workspaceId) => made.some((request) => waits(request) && request.workspaceId === workspaceId),
    })
    const decide = (id: string, state: 'approved' | 'denied') => {
      const request = made.find((candidate) => candidate.id === id && waits(candidate))
      if (!request) return undefined
      // An approval the workspace has confirmed, with the grant it gave.
      const decided = { ...request, state, resolvedBy: 'ada', resolvedAt: new Date(), ...(state === 'approved' && { grantId: `grant-${id}` }) }
      made = made.map((candidate) => (candidate === request ? decided : candidate))
      return decided
    }
    return joinPreviewAdmins(settings, models, formats, updates, reportsPreviewAdmin(), audit, directory, previewAdmin({
      getSettings: async () => ({
        ...await settings.getSettings(),
        formats: (await formats.getSettings()).formats,
        gatewayModels: (await models.getSettings()).gatewayModels,
        adminWorkspaceAccess: { effective: 'content', chosen: 'content', max: 'content' },
        superAdmin: true,
        adminWorkspaceWrites: true,
      }),
      listContentAccessRequests: async (query = {}) => [
        ...made.filter((request) => (!query.pending || waits(request)) && (!query.ids || query.ids.includes(request.id))),
        ...await audit.listContentAccessRequests(query),
      ],
      approveContentAccess: async (id) => decide(id, 'approved') ?? audit.approveContentAccess(id),
      denyContentAccess: async (id) => {
        if (!decide(id, 'denied')) await audit.denyContentAccess(id)
      },
    }))
  })
  return admin
}

/**
 * The admin area whole, in the app's frame, over one fake deployment: the real page and the real
 * sidebar in the app's own sidebar's place, with something waiting in each part that can have
 * something wait. What is showing is in the address, as it is in the app, so that a part, a
 * report, an account or a workspace can be linked.
 */
export const AdminAreaPages = ({ search, onSearchChange, onClose, href }: AdminAreaPagesProps) => {
  const narrow = useNarrowScreen()
  const admin = useAreaAdmin()
  const { section, report, list, user, workspace, ...rest } = search
  const fromReport = section === 'directory' ? report : undefined
  const auditFilter: AuditFilter = section === 'audit' ? { ...rest, ...(workspace !== undefined && { workspace }) } : {}
  const target: InspectTarget | undefined = section !== 'directory' ? undefined : user !== undefined ? { user } : workspace !== undefined ? { workspace } : undefined

  const page = (
    <AdminPane
      section={section}
      onSectionChange={(next) => onSearchChange(next === undefined ? {} : { section: next })}
      sectionHref={(id) => href({ section: id })}
      audit={{ filter: auditFilter, onFilterChange: (filter) => onSearchChange({ section: 'audit', ...filter }, true) }}
      report={section === 'reports' ? report : undefined}
      onOpenReport={(next) => onSearchChange({ section: 'reports', ...(next !== undefined && { report: next }) })}
      reportHref={(id) => href({ section: 'reports', report: id })}
      directory={{ list: list ?? 'people', target, report: fromReport }}
      onDirectoryListChange={(next) => onSearchChange({ section: 'directory', ...(next === 'workspaces' && { list: next }) }, true)}
      onInspect={(next, from) => onSearchChange(next ? { ...targetSearch(next), ...(from !== undefined && { report: from }) } : { section: 'directory', ...(workspace !== undefined && { list: 'workspaces' as const }) })}
      inspectHref={(next, from) => href({ ...targetSearch(next), ...(from !== undefined && { report: from }) })}
      onShowWorkspaceAudit={(id) => onSearchChange({ section: 'audit', workspace: id })}
      workspaceAuditHref={(id) => href({ section: 'audit', workspace: id })}
    />
  )

  return (
    <ApiContext value={SESSION}>
      <FeedbackReportsContext value={FEEDBACK_SHOWN}>
        <AdminCapabilityProvider admin={admin}>
          <AdminSummaryProvider>
            <div className="h-dvh bg-kumo-canvas">
              {narrow
                ? <NarrowShell>{page}</NarrowShell>
                : (
                    <AppShell
                      sidebar={(collapsed) => (
                        <AdminSidebar current={section} onSelect={(next) => onSearchChange({ section: next }, true)} sectionHref={(id) => href({ section: id })} onClose={onClose} collapsed={collapsed} />
                      )}
                      aside={null}
                    >
                      {page}
                    </AppShell>
                  )}
            </div>
          </AdminSummaryProvider>
        </AdminCapabilityProvider>
      </FeedbackReportsContext>
    </ApiContext>
  )
}
