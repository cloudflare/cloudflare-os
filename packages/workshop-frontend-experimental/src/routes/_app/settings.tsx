import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { auditFilterOf, type AuditFilter } from '@/settings/admin/audit/auditFilter'
import { openReportOf } from '@/settings/admin/reports/reportFilter'
import { usageShownOf, type UsageShown } from '@/settings/admin/usage/usageFigures'
import { SettingsPane } from '@/settings/SettingsPane'
import { isSettingsSection, type SettingsSection } from '@/settings/settingsSections'
import { furtherIntoSettings, intoSettingsPart, reportFromList, settingsMenuSteps } from '../-settingsSteps'

/**
 * The user's settings, in parts: `?section=` names the one showing. Beside a sidebar the parts
 * are chosen there (`_app`); this is how a narrow screen goes into one from the list, and back.
 * The admin's audit log is narrowed by what else its part's address says (`?kind=grant`), which
 * no other part's address keeps, `?report=` is the feedback report open in the Reports part, and
 * `?view=people&days=7` what the Usage part shows.
 */
export const Route = createFileRoute('/_app/settings')({
  validateSearch: (search: Record<string, unknown>): { section?: SettingsSection; report?: string } & AuditFilter & UsageShown => {
    const section = isSettingsSection(search.section) ? search.section : undefined
    return {
      section,
      ...(section === 'admin-reports' && openReportOf(search)),
      ...(section === 'admin-audit' && auditFilterOf(search)),
      ...(section === 'admin-insights' && usageShownOf(search)),
    }
  },
  component: Settings,
})

function Settings() {
  const search = Route.useSearch()
  const { section, report } = search
  // Read again rather than taken as what is left beside the part: whatever else an address says
  // is passed on to here too, malformed or not.
  const auditFilter = section === 'admin-audit' ? auditFilterOf(search) : {}
  const usageShown = section === 'admin-insights' ? usageShownOf(search) : {}
  const navigate = useNavigate()
  const router = useRouter()

  return (
    <SettingsPane
      section={section}
      onSectionChange={(next) => {
        if (next === undefined) {
          // Back to the list of the parts: where this part was gone into from, if it was.
          const back = settingsMenuSteps(router.state.location.state)
          if (back !== undefined) return router.history.go(-back)
          return void navigate({ to: '/settings', replace: true, state: true })
        }
        // A part is gone into from the list, so going back is to the list.
        void navigate({ to: '/settings', search: { section: next }, state: intoSettingsPart })
      }}
      sectionHref={(id) => router.buildLocation({ to: '/settings', search: { section: id } }).href}
      audit={{
        filter: auditFilter,
        // In place, as a part is chosen, so that going back leaves the log rather than undoing its filters one at a time.
        onFilterChange: (filter) => void navigate({ to: '/settings', search: { section: 'admin-audit', ...filter }, replace: true, state: true }),
      }}
      usage={{
        shown: usageShown,
        // A step of its own, so that going back undoes a view, a figure followed, a narrowing or a
        // page turned, one at a time, and the ways out of the settings still go back past them.
        onShownChange: (shown) => void navigate({ to: '/settings', search: { section: 'admin-insights', ...shown }, state: furtherIntoSettings }),
      }}
      reportHref={(id) => router.buildLocation({ to: '/settings', search: { section: 'admin-reports', report: id } }).href}
      report={report}
      // A report is gone into from the list, so going back is to the list: back where it was
      // opened from there, else in its place, as for a report's own address.
      onOpenReport={(next) => {
        if (next !== undefined) return void navigate({ to: '/settings', search: { section: 'admin-reports', report: next }, state: reportFromList })
        if (router.state.location.state.reportOpenedHere) return router.history.back()
        void navigate({ to: '/settings', search: { section: 'admin-reports' }, replace: true, state: true })
      }}
      onShowWorkspaceAudit={(id) => void navigate({ to: '/settings', search: { section: 'admin-audit', workspace: id }, state: furtherIntoSettings })}
      workspaceAuditHref={(id) => router.buildLocation({ to: '/settings', search: { section: 'admin-audit', workspace: id } }).href}
    />
  )
}
