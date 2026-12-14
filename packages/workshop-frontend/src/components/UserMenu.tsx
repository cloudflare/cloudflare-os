import { useRef } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Badge, DropdownMenu } from '@cloudflare/kumo'
import { useAuthenticatedApi } from '../AuthContext'
import { useReportFeedback, type ReportFeedbackContext } from '../features/feedback-reports/ReportFeedbackHost'
import { useFeedbackReportCountRefresh } from '../features/feedback-reports/useFeedbackReportCount'
import { useFeedbackReportsShown } from '../features/feedback-reports/useFeedbackReportsShown'
import { useAvatar } from '../useAvatar'
import { useUiFeatureFlag } from '../FeatureFlagsContext'
import { switchToNextUi } from '../features/ui-variant/switchToNextUi'
import { inNativeApp } from '../features/native-app/nativeApp'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from './menuStyles'

export default function UserMenu({ report }: {
  /** Where the menu is, which a report filed from its Feedback item is about. Absent outside a
   * workspace. */
  report?: ReportFeedbackContext
}) {
  const { authenticatedApi, logout, currentUser, isAdmin } = useAuthenticatedApi()
  const navigate = useNavigate()
  // Users the `workshop-frontend-experimental` flag is on for stay in this UI until they choose the new one here.
  // The native app is not offered it: the new UI has none of what the app relies on this one for
  // (push registration, the unread badge, connect popups).
  const nextUi = useUiFeatureFlag('workshop-frontend-experimental')
  const offerNextUi = nextUi.enabled && !inNativeApp()

  const avatarUrl = useAvatar(authenticatedApi, currentUser?.id)
  // How many of the user's feedback reports hold a reply they have not seen: 0 while Feedback is hidden.
  const feedbackShown = useFeedbackReportsShown()
  const unseen = useFeedbackReportCountRefresh()
  const label = unseen > 0
    ? `Open profile menu, ${unseen} feedback ${unseen === 1 ? 'report' : 'reports'} with a new reply`
    : 'Open profile menu'

  const reportFeedback = useReportFeedback()
  // Takes focus when the Report feedback dialog closes: the menu's item is gone by then.
  const trigger = useRef<HTMLButtonElement>(null)

  const initials = currentUser?.name
    ? currentUser.name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase()
    : 'U'

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <button
            ref={trigger}
            className="relative flex h-11 w-11 cursor-pointer items-center justify-center rounded-full md:h-7 md:w-7"
            title={label}
            aria-label={label}
          >
            <span className="flex h-full w-full items-center justify-center overflow-hidden rounded-full bg-kumo-tint transition-colors hover:bg-kumo-fill">
              {avatarUrl ? (
                <img src={avatarUrl} alt="" className="w-full h-full object-cover" />
              ) : (
                <span className="text-xs font-medium text-kumo-strong">{initials}</span>
              )}
            </span>
            {unseen > 0 && (
              <span
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-kumo-brand ring-2 ring-kumo-canvas"
              />
            )}
          </button>
        }
      />
      <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
        <DropdownMenu.Item
          onClick={() => navigate({ to: '/profile' })}
          className={MENU_ITEM}
        >
          Profile
        </DropdownMenu.Item>
        <DropdownMenu.Item
          onClick={() => navigate({ to: '/providers' })}
          className={MENU_ITEM}
        >
          Providers
        </DropdownMenu.Item>
        {isAdmin && (
          <DropdownMenu.Item
            onClick={() => navigate({ to: '/admin' })}
            className={MENU_ITEM}
          >
            Admin
          </DropdownMenu.Item>
        )}
        {offerNextUi && (
          <DropdownMenu.Item onClick={() => switchToNextUi()} className={MENU_ITEM}>
            Try the new design
          </DropdownMenu.Item>
        )}
        {feedbackShown && (
          <DropdownMenu.Item
            onClick={() => reportFeedback(report ?? {}, trigger.current)}
            className={MENU_ITEM}
          >
            Feedback
            {unseen > 0 && (
              <span
                role="img"
                className="ml-auto inline-flex shrink-0"
                aria-label={`${unseen} ${unseen === 1 ? 'report has' : 'reports have'} a new reply`}
              >
                <Badge variant="blue">{unseen}</Badge>
              </span>
            )}
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          variant="danger"
          onClick={logout}
          className={MENU_ITEM_DANGER}
        >
          Sign out
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}
