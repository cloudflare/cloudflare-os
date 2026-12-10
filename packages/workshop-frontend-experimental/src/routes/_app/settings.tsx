import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { auditFilterOf, type AuditFilter } from '@/settings/admin/audit/auditFilter'
import { SettingsPane } from '@/settings/SettingsPane'
import { isSettingsSection, type SettingsSection } from '@/settings/settingsSections'

/**
 * The user's settings, in parts: `?section=` names the one showing. Beside a sidebar the parts
 * are chosen there (`_app`); this is how a narrow screen goes into one from the list, and back.
 * The admin's audit log is narrowed by what else its part's address says (`?kind=grant`), which
 * no other part's address keeps.
 */
export const Route = createFileRoute('/_app/settings')({
  validateSearch: (search: Record<string, unknown>): { section?: SettingsSection } & AuditFilter => {
    const section = isSettingsSection(search.section) ? search.section : undefined
    return { section, ...(section === 'admin-audit' && auditFilterOf(search)) }
  },
  component: Settings,
})

function Settings() {
  const search = Route.useSearch()
  const { section } = search
  // Read again rather than taken as what is left beside the part: whatever else an address says
  // is passed on to here too, malformed or not.
  const auditFilter = section === 'admin-audit' ? auditFilterOf(search) : {}
  const navigate = useNavigate()
  const router = useRouter()

  return (
    <SettingsPane
      section={section}
      onSectionChange={(next) => {
        if (next === undefined) {
          // Back to the list of the parts: where this part was gone into from, if it was.
          if (router.state.location.state.settingsPartOpenedHere) return router.history.back()
          return void navigate({ to: '/settings', replace: true, state: true })
        }
        // A part is gone into from the list, so going back is to the list.
        void navigate({ to: '/settings', search: { section: next }, state: { settingsPartOpenedHere: true } })
      }}
      sectionHref={(id) => router.buildLocation({ to: '/settings', search: { section: id } }).href}
      audit={{
        filter: auditFilter,
        // In place, as a part is chosen, so that going back leaves the log rather than undoing its filters one at a time.
        onFilterChange: (filter) => void navigate({ to: '/settings', search: { section: 'admin-audit', ...filter }, replace: true, state: true }),
      }}
    />
  )
}
