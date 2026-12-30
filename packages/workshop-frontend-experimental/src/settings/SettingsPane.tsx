import type { ReactNode } from 'react'
import { ArrowLeft01Icon, Settings01Icon } from '@/components/icons'
import { SettingsMenu } from '@/blocks/SettingsMenu'
import { Button, HeaderBubble, PageLayout, useNarrowScreen } from '@gadgets/ui'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useApi } from '@/rpc/ApiContext'
import { AdminAccessSettings } from './admin/AdminAccessSettings'
import { AdminAuditSettings, type AdminAuditSettingsProps } from './admin/AdminAuditSettings'
import { AdminProvider } from './admin/AdminContext'
import { AdminFormatSettings } from './admin/AdminFormatSettings'
import { AdminGeneralSettings } from './admin/AdminGeneralSettings'
import { AdminModelSettings } from './admin/AdminModelSettings'
import { AdminReportSettings } from './admin/AdminReportSettings'
import { AdminWorkspaceSettings } from './admin/AdminWorkspaceSettings'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { AdminServiceSettings } from './admin/AdminServiceSettings'
import { AdminUpdateSettings } from './admin/AdminUpdateSettings'
import { useIsAdmin } from './admin/useIsAdmin'
import { ModelSettings } from './ModelSettings'
import { NotificationSettings } from './NotificationSettings'
import { PreferenceSettings } from './PreferenceSettings'
import { ProfileSettings } from './ProfileSettings'
import { useGatekeeperApps } from '@/gatekeeperApps/GatekeeperAppsContext'
import { appOfNavId, FIRST_SECTION, isAdminSection, isSettingsSection, sectionInfo, settingsNavGroups, type SettingsSection } from './settingsSections'
import { UsageSettings } from './UsageSettings'
import { useOwnAvatar } from './useOwnAvatar'
import { signOut } from '@/rpc/signOut'

export type SettingsPaneProps = {
  /** The part the address names, or none. */
  section?: SettingsSection
  /**
   * A part was gone into from the list of them, or, with none, the way back to the list was
   * taken. Only on a narrow screen, where the list is the page.
   */
  onSectionChange: (section: SettingsSection | undefined) => void
  /** A part's address, so that it can be opened in another tab. */
  sectionHref?: (section: SettingsSection) => string
  /**
   * Goes into a tool's app (`useGatekeeperApps()`), which the list of the parts has after the user's own.
   * Only on a narrow screen, as `onSectionChange`.
   */
  onOpenApp: (appId: string) => void
  /** A tool's app's address, so that it can be opened in another tab. */
  appHref?: (appId: string) => string
  /** What the admin's audit log is narrowed to, which the address holds beside its part, and the way to narrow it. */
  audit: AdminAuditSettingsProps
  /** The feedback report open in the Reports part, from the address. */
  report?: string
  /** Opens a feedback report in the Reports part, or with none goes back to its list. */
  onOpenReport?: (report: string | undefined) => void
  /** A feedback report's address in the Reports part, so that it can be opened in another tab. */
  reportHref?: (report: string) => string
  /** Goes to the Audit part, its log narrowed to a workspace. */
  onShowWorkspaceAudit?: (workspaceId: string) => void
  /** The Audit part's address narrowed to a workspace, so that it can be opened in another tab. */
  workspaceAuditHref?: (workspaceId: string) => string
}

/**
 * The user's settings, a part at a time. Where there is room for a sidebar, the parts are listed
 * there in place of the app's own (`SettingsSidebar`, which the frame draws), and the page is the
 * one that is showing, the first of them where none is named. On a narrow screen there is room
 * for one thing at a time: the list of the parts is the page, and a part is gone into from it,
 * with the way back at the start of its header.
 */
export const SettingsPane = ({ section, onSectionChange, sectionHref, onOpenApp, appHref, audit, report, onOpenReport = () => {}, reportHref, onShowWorkspaceAudit, workspaceAuditHref }: SettingsPaneProps) => {
  const { user } = useApi()
  const avatarUrl = useOwnAvatar()
  const narrow = useNarrowScreen()
  const admin = useIsAdmin()
  const feedbackShown = useFeedbackReportsShown()
  const apps = useGatekeeperApps().map(({ id, title, icon }) => ({ id, title, iconUrl: icon?.url, href: appHref?.(id) }))
  // The deployment's parts are only an admin's: anyone else named one is shown the first of their
  // own, once the server has said which they are.
  const named = section && isAdminSection(section) && admin === false ? undefined : section
  const shown = narrow ? named : (named ?? FIRST_SECTION)
  const info = shown && sectionInfo(shown)
  useDocumentTitle(info ? `${info.label} · Settings` : 'Settings')

  const parts: Record<SettingsSection, ReactNode> = {
    profile: <ProfileSettings />,
    usage: <UsageSettings />,
    models: <ModelSettings />,
    preferences: <PreferenceSettings />,
    notifications: <NotificationSettings />,
    'admin-general': <AdminGeneralSettings />,
    'admin-services': <AdminServiceSettings />,
    'admin-formats': <AdminFormatSettings />,
    'admin-models': <AdminModelSettings />,
    'admin-access': <AdminAccessSettings />,
    'admin-workspaces': <AdminWorkspaceSettings />,
    'admin-audit': <AdminAuditSettings {...audit} />,
    'admin-reports': <AdminReportSettings reportId={report} onOpenReport={onOpenReport} reportHref={reportHref} onShowWorkspaceAudit={onShowWorkspaceAudit} workspaceAuditHref={workspaceAuditHref} />,
    'admin-updates': <AdminUpdateSettings />,
  }

  // What the page is, which its header says and nothing under it repeats: the part that is
  // showing, or the settings, where the page is the list of them.
  const Glyph = info?.icon ?? Settings01Icon
  const name = (
    // The one bubble from part to part, which grows or shrinks to the next one's name.
    <HeaderBubble name="settings">
      <h1 className="flex h-(--control-size) items-center gap-2 rounded-full bg-kumo-base pr-(--control-pad) pl-(--control-pad-icon) text-(length:--control-text) font-medium text-kumo-default ring-1 ring-kumo-line [&>svg]:size-[1.125em]">
        <Glyph aria-hidden="true" />
        {info?.label ?? 'Settings'}
      </h1>
    </HeaderBubble>
  )

  return (
    // Held across the parts, so that a visit is one admin session in the audit log.
    <AdminProvider enabled={admin === true}>
      <PageLayout
        header={narrow && info
          ? (
              // Gone into from the list, which the way back is to, before what it is.
              <nav aria-label="Breadcrumb" className="flex items-center gap-1.5">
                <HeaderBubble>
                  <Button icon={ArrowLeft01Icon} aria-label="Back to Settings" onClick={() => onSectionChange(undefined)} />
                </HeaderBubble>
                {name}
              </nav>
            )
          : name}
      >
        {info
          ? (
              // Another part is another page, cut to.
              <div key={info.id} className="mx-auto flex w-full max-w-3xl flex-col gap-12 pt-4 pb-12">
                {isAdminSection(info.id) && !admin
                  ? <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading…</p>
                  : parts[info.id]}
              </div>
            )
          : (
              <SettingsMenu
                user={{ name: user.name, detail: user.id === user.name ? undefined : user.id, avatarUrl }}
                groups={settingsNavGroups(sectionHref, admin, feedbackShown, apps)}
                onSelect={(id) => {
                  const app = appOfNavId(id)
                  if (app !== undefined) return onOpenApp(app)
                  // The ids are the parts' own, which the block knows only as strings.
                  if (isSettingsSection(id)) onSectionChange(id)
                }}
                onSignOut={signOut}
              />
            )}
      </PageLayout>
    </AdminProvider>
  )
}
