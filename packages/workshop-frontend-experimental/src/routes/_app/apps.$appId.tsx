import { createFileRoute, useNavigate, useParams, useRouter } from '@tanstack/react-router'
import { formatAsideRef } from '@/aside/asideItems'
import { ArrowLeft01Icon } from '@/components/icons'
import { GatekeeperAppPane } from '@/gatekeeperApps/GatekeeperAppPane'
import { useGatekeeperApps } from '@/gatekeeperApps/GatekeeperAppsContext'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { Button, HeaderBubble, useNarrowScreen } from '@gadgets/ui'
import { atSettingsStart, furtherIntoSettings, settingsMenuSteps } from '../-settingsSteps'

/**
 * A gatekeeper's management app (`listGatekeeperApps()`), by its gatekeeper's id: whichever the
 * backend lists, none of them known here. It is one of the settings, listed after the user's
 * own parts, which `_app` lists beside it as on the settings' own page. What follows its id in
 * the address is the app's own path (`apps.$appId.$`), which the app is given and asks to change.
 */
export const Route = createFileRoute('/_app/apps/$appId')({
  component: GatekeeperApp,
})

function GatekeeperApp() {
  const { appId } = Route.useParams()
  // Not strict, as the place in the app is the child route's.
  const { _splat } = useParams({ strict: false })
  const navigate = useNavigate()
  const router = useRouter()
  const narrow = useNarrowScreen()
  const title = useGatekeeperApps().find(({ id }) => id === appId)?.title
  useDocumentTitle(title && `${title} · Settings`)
  // A trailing slash names the same place; the app never sees an empty last segment.
  const path = `/${(_splat ?? '').replace(/\/+$/, '')}`
  // As a part's way back: to the list of the parts it was gone into from, or else in the place of
  // where the settings started, past the steps taken in the app, so that going back leaves them.
  const backToSettings = () => {
    const { state } = router.state.location
    const back = settingsMenuSteps(state)
    if (back !== undefined) return router.history.go(-back)
    atSettingsStart(router.history, state, () => void navigate({ to: '/settings', replace: true, state: true }))
  }
  return (
    // On a narrow screen, under the way back to the settings, which the app's own page knows
    // nothing of to leave room for.
    <div className={narrow ? 'relative flex min-h-0 flex-1 flex-col pt-16' : 'flex min-h-0 flex-1 flex-col'}>
      {narrow && (
        // Where a page's header starts.
        <div className="absolute top-3 left-3 z-20 flex">
          <HeaderBubble>
            <Button icon={ArrowLeft01Icon} aria-label="Back to Settings" onClick={backToSettings} />
          </HeaderBubble>
        </div>
      )}
      {/* Keyed, so that another app starts afresh. */}
      <GatekeeperAppPane
        key={appId}
        gatekeeperId={appId}
        title={title}
        path={path}
        // Checked already, and kept under the app's own address, so it goes nowhere else. A step
        // within it is one further into the settings, which their way out goes back past.
        onNavigatePath={(to, replace) => navigate({ to: '/apps/$appId/$', params: { appId, _splat: to.slice(1) }, replace, state: replace ? true : furtherIntoSettings })}
        onOpenWorkspace={({ workspaceId, gadgetId }) =>
          void navigate({ to: '/workspace/$workspaceId', params: { workspaceId }, search: { open: gadgetId === undefined ? undefined : formatAsideRef({ kind: 'output', workpieceId: gadgetId }) } })}
        onOpenPrompt={(prompt) => void navigate({ to: '/', state: { draft: prompt } })}
      />
    </div>
  )
}
