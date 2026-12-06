import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { SettingsPane } from '@/settings/SettingsPane'
import { isSettingsSection, type SettingsSection } from '@/settings/settingsSections'
import { furtherIntoSettings, intoSettingsPart, reportFromList, settingsMenuSteps } from '../-settingsSteps'

// The router reads a search value as JSON where it can, so an id made of digits is a number.
const idOf = (value: unknown) => (typeof value === 'string' && value !== '' ? value : typeof value === 'number' ? String(value) : undefined)

/**
 * The user's settings, in parts: `?section=` names the one showing. Beside a sidebar the parts
 * are chosen there (`_app`); this is how a narrow screen goes into one from the list, and back.
 * `?report=` is the issue report open in the Reports part, and `?workspace=` the workspace the
 * Audit part's log starts narrowed to.
 */
export const Route = createFileRoute('/_app/settings')({
  validateSearch: (search: Record<string, unknown>): { section?: SettingsSection; report?: string; workspace?: string } => ({
    section: isSettingsSection(search.section) ? search.section : undefined,
    report: search.section === 'admin-reports' ? idOf(search.report) : undefined,
    workspace: search.section === 'admin-audit' ? idOf(search.workspace) : undefined,
  }),
  component: Settings,
})

function Settings() {
  const { section, report, workspace } = Route.useSearch()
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
      reportHref={(id) => router.buildLocation({ to: '/settings', search: { section: 'admin-reports', report: id } }).href}
      report={report}
      // A report is gone into from the list, so going back is to the list: back where it was
      // opened from there, else in its place, as for a report's own address.
      onOpenReport={(next) => {
        if (next !== undefined) return void navigate({ to: '/settings', search: { section: 'admin-reports', report: next }, state: reportFromList })
        if (router.state.location.state.reportOpenedHere) return router.history.back()
        void navigate({ to: '/settings', search: { section: 'admin-reports' }, replace: true, state: true })
      }}
      auditWorkspace={workspace}
      onShowWorkspaceAudit={(id) => void navigate({ to: '/settings', search: { section: 'admin-audit', workspace: id }, state: furtherIntoSettings })}
      workspaceAuditHref={(id) => router.buildLocation({ to: '/settings', search: { section: 'admin-audit', workspace: id } }).href}
    />
  )
}
