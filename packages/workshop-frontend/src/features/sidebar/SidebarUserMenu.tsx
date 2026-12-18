import { useRef } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Badge, DropdownMenu } from '@cloudflare/kumo'
import { useAuthenticatedApi } from '../../AuthContext'
import { useAvatar } from '../../useAvatar'
import { useTheme } from '../../ThemeContext'
import type { ThemeMode } from '../../theme'
import { useGatekeeperApps } from '../../useGatekeeperApps'
import { useExpiredAccounts } from '../../components/ExpiredAccountsProvider'
import { initials } from '../../components/PersonAvatar'
import { useReportFeedback } from '../feedback-reports/ReportFeedbackHost'
import { useFeedbackReportCountRefresh } from '../feedback-reports/useFeedbackReportCount'
import { useFeedbackReportsShown } from '../feedback-reports/useFeedbackReportsShown'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from '../../components/menuStyles'

const THEMES: { mode: ThemeMode; label: string }[] = [
  { mode: 'system', label: 'System' },
  { mode: 'light', label: 'Light' },
  { mode: 'dark', label: 'Dark' },
]

/**
 * The sidebar's footer: the user's avatar and name, opening the menu that holds everything that
 * is not a list: Account, Models, Connected accounts, the gatekeepers' own apps, Admin, Feedback
 * reports, the theme and signing out. Collapsed, only the avatar shows.
 */
const SidebarUserMenu = ({ collapsed }: { collapsed: boolean }) => {
  const { authenticatedApi, logout, currentUser, isAdmin } = useAuthenticatedApi()
  const navigate = useNavigate()
  const avatarUrl = useAvatar(authenticatedApi, currentUser?.id)
  const { themeMode, setThemeMode } = useTheme()
  const gatekeeperApps = useGatekeeperApps()
  const expired = useExpiredAccounts().length
  const feedbackShown = useFeedbackReportsShown()
  const unseen = useFeedbackReportCountRefresh()
  const reportFeedback = useReportFeedback()
  // Takes focus back when the Report feedback dialog closes: the menu's item is gone by then.
  const trigger = useRef<HTMLButtonElement>(null)

  const name = currentUser?.name || 'Account'
  const flagged = unseen > 0 || expired > 0
  const label = [
    `${name}, open account menu`,
    expired > 0 && `${expired} connected ${expired === 1 ? 'account needs' : 'accounts need'} reconnecting`,
    unseen > 0 && `${unseen} feedback ${unseen === 1 ? 'report' : 'reports'} with a new reply`,
  ].filter(Boolean).join(', ')

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={(
          <button
            ref={trigger}
            type="button"
            aria-label={label}
            title={collapsed ? name : undefined}
            className={[
              'flex h-9 min-w-0 cursor-pointer items-center gap-2 rounded-md text-[13px] text-kumo-default transition-colors',
              'hover:bg-kumo-tint data-[popup-open]:bg-kumo-tint',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring',
              collapsed ? 'w-9 justify-center' : 'w-full px-2',
            ].join(' ')}
          >
            <span className="relative flex size-5 shrink-0">
              <span className="flex size-5 items-center justify-center overflow-hidden rounded-full bg-kumo-fill text-[9px] font-semibold text-kumo-strong">
                {avatarUrl ? <img src={avatarUrl} alt="" className="size-full object-cover" /> : initials(name)}
              </span>
              {flagged && (
                <span aria-hidden className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-kumo-warning ring-2 ring-kumo-base" />
              )}
            </span>
            {!collapsed && <span className="min-w-0 flex-1 truncate text-left">{name}</span>}
          </button>
        )}
      />
      <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE} side="top" align="start">
        <DropdownMenu.Item className={MENU_ITEM} onClick={() => navigate({ to: '/profile' })}>Account</DropdownMenu.Item>
        <DropdownMenu.Item className={MENU_ITEM} onClick={() => navigate({ to: '/providers' })}>Models</DropdownMenu.Item>
        <DropdownMenu.Item className={MENU_ITEM} onClick={() => navigate({ to: '/gatekeepers' })}>
          Connected accounts
          {expired > 0 && (
            <span role="img" className="ml-auto inline-flex" aria-label={`${expired} ${expired === 1 ? 'needs' : 'need'} reconnecting`}>
              <Badge variant="orange">{expired}</Badge>
            </span>
          )}
        </DropdownMenu.Item>
        {gatekeeperApps.map((app) => (
          <DropdownMenu.Item
            key={app.id}
            className={MENU_ITEM}
            onClick={() => navigate({ to: '/gatekeepers/$appId/$', params: { appId: app.id, _splat: '' } })}
          >
            {app.title}
          </DropdownMenu.Item>
        ))}
        {isAdmin && (
          <DropdownMenu.Item className={MENU_ITEM} onClick={() => navigate({ to: '/admin' })}>Admin</DropdownMenu.Item>
        )}
        {feedbackShown && (
          <>
            <DropdownMenu.Separator />
            <DropdownMenu.Item className={MENU_ITEM} onClick={() => navigate({ to: '/feedback' })}>
              Feedback reports
              {unseen > 0 && (
                <span role="img" className="ml-auto inline-flex" aria-label={`${unseen} with a new reply`}>
                  <Badge variant="blue">{unseen}</Badge>
                </span>
              )}
            </DropdownMenu.Item>
            <DropdownMenu.Item className={MENU_ITEM} onClick={() => reportFeedback({}, trigger.current)}>
              Report feedback…
            </DropdownMenu.Item>
          </>
        )}
        <DropdownMenu.Separator />
        <DropdownMenu.Sub>
          <DropdownMenu.SubTrigger className={MENU_ITEM}>Theme</DropdownMenu.SubTrigger>
          <DropdownMenu.SubContent className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
            <DropdownMenu.RadioGroup value={themeMode} onValueChange={(mode: ThemeMode) => setThemeMode(mode)}>
              {THEMES.map(({ mode, label: themeLabel }) => (
                <DropdownMenu.RadioItem key={mode} value={mode} className={MENU_ITEM}>
                  {themeLabel}
                  <DropdownMenu.RadioItemIndicator />
                </DropdownMenu.RadioItem>
              ))}
            </DropdownMenu.RadioGroup>
          </DropdownMenu.SubContent>
        </DropdownMenu.Sub>
        <DropdownMenu.Separator />
        <DropdownMenu.Item variant="danger" className={MENU_ITEM_DANGER} onClick={logout}>Sign out</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

export default SidebarUserMenu
