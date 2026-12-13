import { useCallback, useState, type ReactNode } from 'react'
import { ArrowLeft01Icon, Settings01Icon } from '@/components/icons'
import { SettingsMenu } from '@/blocks/SettingsMenu'
import { cn } from '@cloudflare/kumo/utils'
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
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { AdminServiceSettings } from './admin/AdminServiceSettings'
import { AdminUpdateSettings } from './admin/AdminUpdateSettings'
import { AdminUsageSettings, type AdminUsageSettingsProps } from './admin/AdminUsageSettings'
import { useIsAdmin } from './admin/useIsAdmin'
import { ModelSettings } from './ModelSettings'
import { NotificationSettings } from './NotificationSettings'
import { PreferenceSettings } from './PreferenceSettings'
import { ProfileSettings } from './ProfileSettings'
import { FIRST_SECTION, isAdminSection, sectionInfo, settingsNavGroups, type SettingsSection } from './settingsSections'
import { UsageSettings } from './UsageSettings'
import { useOwnAvatar } from './useOwnAvatar'
import { signOut } from '@/rpc/signOut'

/**
 * A part's header on a narrow screen: on a bar of the page's own colour across the top, rather than
 * floating over what scrolls under it, where a part's figures and charts would show between its
 * bubbles; and a hairline under it once there is something under it.
 */
const SolidHeader = ({ children }: { children: ReactNode }) => {
  const [scrolled, setScrolled] = useState(false)
  // The page's scrolling, heard from around the header, as the page is the header's sibling. Only
  // a scroll up or down counts, not a table's sideways.
  const listen = useCallback((bar: HTMLDivElement | null) => {
    const page = bar?.closest('header')?.parentElement
    if (!page) return
    const scroll = (event: Event) => {
      const box = event.target
      if (box instanceof HTMLElement && box.scrollHeight > box.clientHeight + 1) setScrolled(box.scrollTop > 0)
    }
    page.addEventListener('scroll', scroll, { capture: true, passive: true })
    return () => page.removeEventListener('scroll', scroll, { capture: true })
  }, [])
  return (
    <div
      ref={listen}
      // Out to the header's edges, past the room it leaves at its start, and as far in again.
      className={cn(
        '-m-3 -ms-[calc(0.75rem+var(--header-lead,0px))] flex flex-1 items-center border-b bg-kumo-base p-3 ps-[calc(0.75rem+var(--header-lead,0px))] transition-colors motion-reduce:transition-none',
        scrolled ? 'border-kumo-line' : 'border-transparent',
      )}
    >
      {children}
    </div>
  )
}

// The parts with tables and charts to lay out, which have the room of a wide page (PageLayout's `wide`); the rest read as a column of text does.
const WIDE_SECTIONS = new Set<SettingsSection>(['admin-insights'])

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
  /** What the admin's audit log is narrowed to, which the address holds beside its part, and the way to narrow it. */
  audit: AdminAuditSettingsProps
  /** The view and window of the admin's Usage part, which the address holds beside it, and the way to change them. */
  usage: AdminUsageSettingsProps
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
export const SettingsPane = ({ section, onSectionChange, sectionHref, audit, usage, report, onOpenReport = () => {}, reportHref, onShowWorkspaceAudit, workspaceAuditHref }: SettingsPaneProps) => {
  const { user } = useApi()
  const avatarUrl = useOwnAvatar()
  const narrow = useNarrowScreen()
  const admin = useIsAdmin()
  const feedbackShown = useFeedbackReportsShown()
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
    'admin-insights': <AdminUsageSettings {...usage} />,
    'admin-general': <AdminGeneralSettings />,
    'admin-services': <AdminServiceSettings />,
    'admin-formats': <AdminFormatSettings />,
    'admin-models': <AdminModelSettings />,
    'admin-access': <AdminAccessSettings />,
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
        wide={info !== undefined && WIDE_SECTIONS.has(info.id)}
        header={narrow && info
          ? (
              // Gone into from the list, which the way back is to, before what it is.
              <SolidHeader>
                <nav aria-label="Breadcrumb" className="flex items-center gap-1.5">
                  <HeaderBubble>
                    <Button icon={ArrowLeft01Icon} aria-label="Back to Settings" onClick={() => onSectionChange(undefined)} />
                  </HeaderBubble>
                  {name}
                </nav>
              </SolidHeader>
            )
          : name}
      >
        {info
          ? (
              // Another part is another page, cut to.
              <div key={info.id} className={cn('mx-auto flex w-full flex-col gap-12 pt-4 pb-12', !WIDE_SECTIONS.has(info.id) && 'max-w-3xl')}>
                {isAdminSection(info.id) && !admin
                  ? <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading…</p>
                  : parts[info.id]}
              </div>
            )
          : (
              <SettingsMenu
                user={{ name: user.name, detail: user.id === user.name ? undefined : user.id, avatarUrl }}
                groups={settingsNavGroups(sectionHref, admin, feedbackShown)}
                // The ids are the parts' own, which the block knows only as strings.
                onSelect={(id) => onSectionChange(id as SettingsSection)}
                onSignOut={signOut}
              />
            )}
      </PageLayout>
    </AdminProvider>
  )
}
