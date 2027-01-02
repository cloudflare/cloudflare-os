import { logRpcFailure } from '../rpcErrors'
import { useState, useEffect } from 'react'
import { createRootRoute, Outlet, useMatch, useRouterState } from '@tanstack/react-router'
import { TooltipProvider, Toasty } from '@cloudflare/kumo'
import { RpcStub } from 'capnweb'
import { AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { useRpcStub, useConnectionLost } from '../RpcContext'
import { useAuth, CF_ACCESS_MODE } from '../useAuth'
import { AuthProvider } from '../AuthContext'
import { HANDOFF_PATH } from '../connectHandoff'
import { FeatureFlagsProvider } from '../FeatureFlagsContext'
import Header from '../components/Header'
import AppShell from '../components/AppShell/AppShell'
import LoginPage from '../LoginPage'
import OnboardingWizard from '../OnboardingWizard'
import AccountSelectionModal from '../components/billing/AccountSelectionModal'
import { NotificationBridge } from '../features/notifications/NotificationBridge'
import { ExpiredAccountsProvider } from '../components/ExpiredAccountsProvider'
import { BrowserPushBridge } from '../features/notifications/BrowserPushBridge'
import { UnreadStateBridge } from '../features/notifications/UnreadStateBridge'
import {
  DeviceSessionHandoff,
  hasDeviceSessionParameters,
} from '../features/native-app/DeviceSessionHandoff'
import { NativeAppBridge } from '../features/native-app/NativeAppBridge'
import { ACCESS_SIGNED_IN_PATH } from '../features/stale-session/accessSession'
import { PageUpdateNotice } from '../features/stale-session/PageUpdateNotice'
import { ReportFeedbackProvider } from '../features/feedback-reports/ReportFeedbackHost'
import { useWorkspaceId } from '../workspaceUrlIds'

export const Route = createRootRoute({
  component: RootComponent,
})

function RootComponent() {
  const rpcStub = useRpcStub()
  const connectionLost = useConnectionLost()
  const { isAuthenticated, authenticatedApi, isLoading, error, logout, login } = useAuth(rpcStub)
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  // The workspace its address names, once known (see workspaceUrlIds.ts).
  const workspaceId = useWorkspaceId(
    useMatch({ from: '/workspace/$id', shouldThrow: false })?.params.id)

  // Routes that don't require auth (public routes)
  const isSignup = pathname === '/signup'
  const isBlueprint = pathname.startsWith('/blueprint/')
  // The connect / sign-in handoff popup needs no shell and must not wait on auth: a sign-in popup
  // has no session, and ConnectHandoffPage runs its own useAuth for connects.
  const isHandoff = pathname === HANDOFF_PATH
  // Likewise the window to sign in again in ends on a page of its own (see AccessSignedInPage).
  const isAccessSignedIn = pathname === ACCESS_SIGNED_IN_PATH

  // A standalone (no app shell) render is used for the handoff popup and for signed-out visitors
  // of public routes. Signed-in users get the full app chrome so public pages (esp. the blueprint
  // detail) feel native — sidebar and all — instead of floating on a bare page.
  const standalone = isSignup || isHandoff || isAccessSignedIn || (isBlueprint && !isAuthenticated)

  // The workspace editor renders fullscreen (no app chrome), as does a link to one gadget
  // (/gadget/), which opens in it; a legacy /gadget/ workspace URL, too, so the chrome doesn't
  // flash in during its redirect to /workspace/.
  const isWorkspaceEditor = pathname.startsWith('/workspace/') || pathname.startsWith('/gadget/')

  const handleLoginSuccess = () => {
    const token = localStorage.getItem('authToken')
    if (token) {
      login(token)
    }
  }

  // Loading state
  if (isLoading && !standalone) {
    return (
      <div className="flex min-h-full items-center justify-center flex-col gap-4 bg-kumo-base">
        <div className="w-8 h-8 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
        <p className="text-sm text-kumo-subtle">{connectionLost ? 'Waiting for server…' : 'Loading...'}</p>
      </div>
    )
  }

  // Auth error
  if (error && !standalone) {
    return (
      <div className="flex min-h-full items-center justify-center flex-col gap-4 bg-kumo-base p-6">
        <p className="text-sm text-kumo-danger">Authentication error: {error}</p>
        <button
          onClick={() => window.location.reload()}
          className="px-4 py-2 text-sm font-medium text-kumo-inverse bg-kumo-brand rounded-lg hover:bg-kumo-brand-hover transition-colors"
        >
          Retry
        </button>
      </div>
    )
  }

  // CF Access mode: show spinner while pipelined auth resolves
  if (!isAuthenticated && CF_ACCESS_MODE && !standalone) {
    return (
      <div className="flex min-h-full items-center justify-center flex-col gap-4 bg-kumo-base">
        <div className="w-8 h-8 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
        <p className="text-sm text-kumo-subtle">Authenticating...</p>
      </div>
    )
  }

  // Not authenticated and not a public route — show login
  if (!isAuthenticated && !standalone) {
    return <LoginPage rpcStub={rpcStub} onLoginSuccess={handleLoginSuccess} />
  }

  // Signed-out visitors of public routes render without the auth wrapper / app shell.
  if (standalone) {
    const showHeader = !isSignup && !isHandoff && !isAccessSignedIn
    return (
      <TooltipProvider>
        <Toasty>
          <PageUpdateNotice />
          <div className="flex h-full min-h-0 flex-col">
            {showHeader && <Header />}
            <main className="min-h-0 flex-1 overflow-y-auto">
              <Outlet />
            </main>
          </div>
        </Toasty>
      </TooltipProvider>
    )
  }

  // Authenticated — render the full shell (with onboarding gate)
  // authenticatedApi is guaranteed non-null here: isLoading, error, and
  // !isAuthenticated branches all return early above.
  if (!authenticatedApi) return null
  // The native handoff is a dedicated destination: never render the Workshop home page
  // behind it while the browser is returning credentials to the app.
  if (hasDeviceSessionParameters(window.location.search)) {
    return <DeviceSessionHandoff authenticatedApi={authenticatedApi} />
  }
  return (
    <AuthProvider authenticatedApi={authenticatedApi} onLogout={logout}>
      <FeatureFlagsProvider>
        <TooltipProvider>
          <Toasty>
            <UnreadStateBridge authenticatedApi={authenticatedApi}
              scope={workspaceId !== undefined ? {workspaceId} : 'summary'}>
              <NotificationBridge authenticatedApi={authenticatedApi} />
              <BrowserPushBridge />
              <NativeAppBridge />
              <PageUpdateNotice />
              <ExpiredAccountsProvider authenticatedApi={authenticatedApi}>
                <ReportFeedbackProvider>
                  <AuthenticatedShell
                    authenticatedApi={authenticatedApi}
                    isWorkspaceEditor={isWorkspaceEditor}
                  />
                </ReportFeedbackProvider>
              </ExpiredAccountsProvider>
            </UnreadStateBridge>
          </Toasty>
        </TooltipProvider>
      </FeatureFlagsProvider>
    </AuthProvider>
  )
}

/**
 * Inner shell that checks onboarding status and either shows the wizard
 * or the normal app chrome. Lives inside AuthProvider so the wizard can
 * use useAuthenticatedApi().
 */
function AuthenticatedShell({
  authenticatedApi,
  isWorkspaceEditor,
}: {
  authenticatedApi: RpcStub<AuthenticatedApi>
  isWorkspaceEditor: boolean
}) {
  // null = still checking, true = needs onboarding, false = onboarding done
  const [onboardingNeeded, setOnboardingNeeded] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    authenticatedApi.isOnboardingCompleted().then((completed) => {
      if (!cancelled) setOnboardingNeeded(!completed)
    }).catch((err) => {
      logRpcFailure('Failed to check onboarding status:', err)
      // If the check fails, skip onboarding to avoid blocking the user
      if (!cancelled) setOnboardingNeeded(false)
    })
    return () => { cancelled = true }
  }, [authenticatedApi])

  // Still checking onboarding status
  if (onboardingNeeded === null) {
    return (
      <div className="flex min-h-full items-center justify-center flex-col gap-4 bg-kumo-base">
        <div className="w-8 h-8 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
      </div>
    )
  }

  // Show onboarding wizard
  if (onboardingNeeded) {
    return <OnboardingWizard onComplete={() => setOnboardingNeeded(false)} />
  }

  // Normal app shell. The workspace editor is rendered fullscreen (no chrome); everything else
  // gets the persistent left-rail AppShell. Connection loss is surfaced by a chip in whichever of
  // those two top bars is showing, never by a banner that reflows the page (see ReconnectingChip).
  const fullscreen = isWorkspaceEditor
  return (
    <>
      <AccountSelectionModal />
      {fullscreen ? (
        <main className="h-full min-h-0">
          <Outlet />
        </main>
      ) : (
        <AppShell>
          <Outlet />
        </AppShell>
      )}
    </>
  )
}
