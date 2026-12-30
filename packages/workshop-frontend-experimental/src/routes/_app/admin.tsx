import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { AdminPane } from '@/settings/admin/AdminPane'
import { isAdminSection, type AdminSection } from '@/settings/admin/adminSections'
import { auditFilterOf, type AuditFilter } from '@/settings/admin/audit/auditFilter'
import { directoryOf, type DirectorySearch } from '@/settings/admin/directory/directorySearch'
import type { InspectTarget } from '@/settings/admin/directory/inspectTarget'
import { openReportOf } from '@/settings/admin/reports/reportFilter'
import { atSettingsStart, furtherIntoSettings, intoSettingsPart, reportFromList, settingsMenuSteps } from '../-settingsSteps'

/**
 * The deployment's admin area, in parts: `?section=` names the one showing, the Overview where
 * none is named and there is room for it beside the list of them. Beside a sidebar the parts are
 * chosen there (`_app`); this is how a part is gone into from another, or from the list on a
 * narrow screen, and back. Its steps are counted as the settings' are (`-settingsSteps`), in the
 * same history state, as only one of the two is ever open. The audit log is narrowed by what
 * else its part's address says (`?kind=grant`), `?report=` is the feedback report open in the
 * Reports part, and `?user=` or `?workspace=` the account or workspace open among the people and
 * workspaces, which no other part's address keeps, with `?report=` beside it for the feedback
 * report it was opened from.
 */
export const Route = createFileRoute('/_app/admin')({
  validateSearch: (search: Record<string, unknown>): { section?: AdminSection; report?: string } & AuditFilter & DirectorySearch => {
    const section = isAdminSection(search.section) ? search.section : undefined
    return {
      section,
      ...(section === 'reports' && openReportOf(search)),
      ...(section === 'audit' && auditFilterOf(search)),
      ...(section === 'directory' && directoryOf(search)),
    }
  },
  component: Admin,
})

const targetSearch = (target: InspectTarget, report?: string) => ({
  section: 'directory' as const,
  ...('user' in target ? { user: target.user } : { workspace: target.workspace }),
  ...(report !== undefined && { report }),
})

function Admin() {
  const search = Route.useSearch()
  const { section, report } = search
  // Read again rather than taken as what is left beside the part: whatever else an address says
  // is passed on to here too, malformed or not.
  const auditFilter = section === 'audit' ? auditFilterOf(search) : {}
  const { list = 'people', user, workspace, report: fromReport } = section === 'directory' ? directoryOf(search) : {}
  const navigate = useNavigate()
  const router = useRouter()

  return (
    <AdminPane
      section={section}
      onSectionChange={(next) => {
        if (next === undefined) {
          // Back to the list of the parts: where this part was gone into from, if it was, or else in
          // the place of where the admin area started, past the steps taken in the part.
          const { state } = router.state.location
          const back = settingsMenuSteps(state)
          if (back !== undefined) return router.history.go(-back)
          return atSettingsStart(router.history, state, () => void navigate({ to: '/admin', replace: true, state: true }))
        }
        // A part is gone into from the list, or from the Overview, so going back is to there.
        void navigate({ to: '/admin', search: { section: next }, state: intoSettingsPart })
      }}
      sectionHref={(id) => router.buildLocation({ to: '/admin', search: { section: id } }).href}
      audit={{
        filter: auditFilter,
        // In place, as a part is chosen, so that going back leaves the log rather than undoing its filters one at a time.
        onFilterChange: (filter) => void navigate({ to: '/admin', search: { section: 'audit', ...filter }, replace: true, state: true }),
      }}
      reportHref={(id) => router.buildLocation({ to: '/admin', search: { section: 'reports', report: id } }).href}
      report={section === 'reports' ? report : undefined}
      // A report is gone into from the list, so going back is to the list: back where it was
      // opened from there, else in its place, as for a report's own address.
      onOpenReport={(next) => {
        if (next !== undefined) return void navigate({ to: '/admin', search: { section: 'reports', report: next }, state: reportFromList })
        if (router.state.location.state.reportOpenedHere) return router.history.back()
        void navigate({ to: '/admin', search: { section: 'reports' }, replace: true, state: true })
      }}
      directory={{ list, target: user !== undefined ? { user } : workspace !== undefined ? { workspace } : undefined, report: fromReport }}
      // In place, as the two listings are one page.
      onDirectoryListChange={(next) => void navigate({ to: '/admin', search: { section: 'directory', ...(next === 'workspaces' && { list: next }) }, replace: true, state: true })}
      // An account or a workspace is a step further in, so going back is to where it was opened
      // from: its listing (marked as a report opened from its list is), a report or a request.
      onInspect={(target, from) => {
        const listing = section === 'directory' && user === undefined && workspace === undefined
        if (target !== undefined) return void navigate({ to: '/admin', search: targetSearch(target, from), state: listing ? reportFromList : furtherIntoSettings })
        // Back to the listing: back where it was opened from there, else the listing in its place.
        if (router.state.location.state.reportOpenedHere) return router.history.back()
        void navigate({ to: '/admin', search: { section: 'directory', ...(workspace !== undefined && { list: 'workspaces' as const }) }, replace: true, state: true })
      }}
      inspectHref={(target, from) => router.buildLocation({ to: '/admin', search: targetSearch(target, from) }).href}
      onShowWorkspaceAudit={(id) => void navigate({ to: '/admin', search: { section: 'audit', workspace: id }, state: furtherIntoSettings })}
      workspaceAuditHref={(id) => router.buildLocation({ to: '/admin', search: { section: 'audit', workspace: id } }).href}
    />
  )
}
