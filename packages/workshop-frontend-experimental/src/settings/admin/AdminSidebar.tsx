import { SettingsSidebar } from '@/blocks/SettingsSidebar'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { adminNavGroups, FIRST_ADMIN_SECTION, isAdminSection, type AdminSection } from './adminSections'
import { adminNavState, useAdminSummary } from './AdminSummary'

export type AdminSidebarProps = {
  /** The part that is showing. */
  current?: AdminSection
  onSelect: (section: AdminSection) => void
  /** A part's address, so that it can be opened in another tab. */
  sectionHref?: (section: AdminSection) => string
  /** Leaves the admin area, by the way back over the parts. */
  onClose: () => void
  /** Drawn as a rail one button wide. */
  collapsed?: boolean
}

/**
 * The sidebar while the admin area shows, in the app's own sidebar's place, as the settings' is
 * while they show: the parts by what an admin comes to do, each saying what waits in it, from
 * the summary above (`AdminSummaryProvider`).
 */
export const AdminSidebar = ({ current = FIRST_ADMIN_SECTION, onSelect, sectionHref, onClose, collapsed }: AdminSidebarProps) => {
  const { summary } = useAdminSummary()
  const reportsShown = useFeedbackReportsShown()
  return (
    <SettingsSidebar
      title="Admin"
      groups={adminNavGroups(adminNavState(summary, reportsShown), sectionHref)}
      current={current}
      onSelect={(id) => {
        // The ids are the parts' own, which the block knows only as strings.
        if (isAdminSection(id)) onSelect(id)
      }}
      onClose={onClose}
      collapsed={collapsed}
    />
  )
}
