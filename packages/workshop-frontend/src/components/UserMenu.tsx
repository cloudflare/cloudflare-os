import { useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Badge, DropdownMenu } from '@cloudflare/kumo'
import { useAuthenticatedApi } from '../AuthContext'
import { IssuesPanel } from '../features/issue-reports/IssuesPanel'
import type { ReportIssueContext } from '../features/issue-reports/ReportIssueHost'
import { useIssueReportCountRefresh } from '../features/issue-reports/useIssueReportCount'
import { useIssueReportsShown } from '../features/issue-reports/useIssueReportsShown'
import { useAvatar } from '../useAvatar'
import { useUiFeatureFlag } from '../FeatureFlagsContext'
import { switchToNextUi } from '../features/ui-variant/switchToNextUi'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from './menuStyles'

export default function UserMenu({ report }: {
  /** Where the menu is, which a report filed from the Issues panel it opens is about. Absent
   * outside a workspace. */
  report?: ReportIssueContext
}) {
  const { authenticatedApi, logout, currentUser, isAdmin } = useAuthenticatedApi()
  const navigate = useNavigate()
  // Users the `workshop-frontend-experimental` flag is on for stay in this UI until they choose the new one here.
  const nextUi = useUiFeatureFlag('workshop-frontend-experimental')

  const avatarUrl = useAvatar(authenticatedApi, currentUser?.id)
  // How many of the user's issue reports hold a reply they have not seen: 0 while Issues is hidden.
  const issuesShown = useIssueReportsShown()
  const unseen = useIssueReportCountRefresh()
  const label = unseen > 0
    ? `Open profile menu, ${unseen} issue ${unseen === 1 ? 'report' : 'reports'} with a new reply`
    : 'Open profile menu'

  const trigger = useRef<HTMLButtonElement>(null)
  // The Issues panel, numbered so that each opening reads its list afresh. It lives outside the
  // menu's content, which goes as the menu closes.
  // It keeps where the menu was when it opened, as it reports from there whatever the page shows next.
  const [issuesPanel, setIssuesPanel] = useState<
    { request: number; opener: HTMLElement | null; context: ReportIssueContext } | null>(null)
  // A panel issue reports were hidden under is gone for good: it opens again only from the menu.
  if (!issuesShown && issuesPanel !== null) setIssuesPanel(null)

  const initials = currentUser?.name
    ? currentUser.name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase()
    : 'U'

  return (
    <>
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
          {nextUi.enabled && (
            <DropdownMenu.Item onClick={() => switchToNextUi()} className={MENU_ITEM}>
              Try the new design
            </DropdownMenu.Item>
          )}
          {issuesShown && (
            <DropdownMenu.Item
              onClick={() => setIssuesPanel((last) => ({
              request: (last?.request ?? 0) + 1, opener: trigger.current, context: report ?? {},
            }))}
              className={MENU_ITEM}
            >
              Issues
              {unseen > 0 && (
                <span
                  role="img"
                  className="ml-auto inline-flex shrink-0"
                  aria-label={`${unseen} ${unseen === 1 ? 'issue has' : 'issues have'} a new reply`}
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
      {issuesShown && issuesPanel !== null && (
        <IssuesPanel
          key={issuesPanel.request}
          context={issuesPanel.context}
          opener={issuesPanel.opener}
          onClosed={() => setIssuesPanel((last) => (last?.request === issuesPanel.request ? null : last))}
        />
      )}
    </>
  )
}
