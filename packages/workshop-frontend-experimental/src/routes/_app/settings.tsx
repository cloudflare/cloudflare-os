import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { SettingsPane } from '@/settings/SettingsPane'
import { isSettingsSection, type SettingsSection } from '@/settings/settingsSections'
import { atSettingsStart, intoSettingsPart, settingsMenuSteps } from '../-settingsSteps'

/**
 * The user's settings, in parts: `?section=` names the one showing. Beside a sidebar the parts
 * are chosen there (`_app`); this is how a narrow screen goes into one from the list, and back.
 * The deployment's own settings are not among them: they are its admin area (`/admin`).
 */
export const Route = createFileRoute('/_app/settings')({
  validateSearch: (search: Record<string, unknown>): { section?: SettingsSection } => ({
    section: isSettingsSection(search.section) ? search.section : undefined,
  }),
  component: Settings,
})

function Settings() {
  const { section } = Route.useSearch()
  const navigate = useNavigate()
  const router = useRouter()

  return (
    <SettingsPane
      section={section}
      onSectionChange={(next) => {
        if (next === undefined) {
          // Back to the list of the parts: where this part was gone into from, if it was, or else in
          // the place of where the settings started, past the steps taken in the part.
          const { state } = router.state.location
          const back = settingsMenuSteps(state)
          if (back !== undefined) return router.history.go(-back)
          return atSettingsStart(router.history, state, () => void navigate({ to: '/settings', replace: true, state: true }))
        }
        // A part is gone into from the list, so going back is to the list.
        void navigate({ to: '/settings', search: { section: next }, state: intoSettingsPart })
      }}
      sectionHref={(id) => router.buildLocation({ to: '/settings', search: { section: id } }).href}
      // Gone into from the list as a part is, so going back is to the list.
      onOpenApp={(appId) => void navigate({ to: '/apps/$appId', params: { appId }, state: intoSettingsPart })}
      appHref={(appId) => router.buildLocation({ to: '/apps/$appId', params: { appId } }).href}
    />
  )
}
