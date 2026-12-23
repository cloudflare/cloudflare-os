import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft01Icon, SecurityCheckIcon } from '@/components/icons'
import type { AdminFeedbackReport } from '@gadgets/workshop-shared/api'
import { SettingsMenu } from '@/blocks/SettingsMenu'
import { Button, HeaderBubble, PageLayout, useNarrowScreen } from '@gadgets/ui'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { AdminAgentSettings } from './AdminAgentSettings'
import { AdminAuditSettings, type AdminAuditSettingsProps } from './AdminAuditSettings'
import { AdminBrandingSettings } from './AdminBrandingSettings'
import { AdminDirectory, type DirectoryList } from './AdminDirectory'
import { AdminInspectionSettings } from './AdminInspectionSettings'
import { AdminModelSettings } from './AdminModelSettings'
import { AdminOverview } from './AdminOverview'
import { AdminReportSettings } from './AdminReportSettings'
import { adminNavGroups, adminSectionInfo, FIRST_ADMIN_SECTION, isAdminSection, type AdminSection } from './adminSections'
import { AdminServiceSettings } from './AdminServiceSettings'
import { AdminSignUpSettings } from './AdminSignUpSettings'
import { adminNavState, useAdminSummary } from './AdminSummary'
import { AdminUpdateSettings } from './AdminUpdateSettings'
import { reasonKey, type InspectTarget } from './directory/inspectTarget'
import { createReportDrafts } from './reports/reportDrafts'
import type { ReportFilter } from './reports/reportFilter'
import { useIsAdmin } from './useIsAdmin'

export type AdminPaneProps = {
  /** The part the address names, or none. */
  section?: AdminSection
  /**
   * A part was gone into, or, with none, the way back to the list of them was taken, which is
   * only on a narrow screen, where the list is the page.
   */
  onSectionChange: (section: AdminSection | undefined) => void
  /** A part's address, so that it can be opened in another tab. */
  sectionHref?: (section: AdminSection) => string
  /** What the audit log is narrowed to, which the address holds beside its part, and the way to narrow it. */
  audit: AdminAuditSettingsProps
  /** The feedback report open in the Reports part, from the address. */
  report?: string
  /** Opens a feedback report in the Reports part, or with none goes back to its list. */
  onOpenReport: (report: string | undefined) => void
  /** A feedback report's address in the Reports part, so that it can be opened in another tab. */
  reportHref?: (report: string) => string
  /**
   * Which of the people and the workspaces are listed, and the account or workspace open among
   * them with the feedback report it was opened from, by its id, all from the address.
   */
  directory: { list: DirectoryList; target?: InspectTarget; report?: string }
  onDirectoryListChange: (list: DirectoryList) => void
  /**
   * Goes to an account or a workspace among the people and workspaces, from the feedback report
   * `fromReport` names where it is the way in, or with no target back to their listing.
   */
  onInspect: (target: InspectTarget | undefined, fromReport?: string) => void
  /** That account's or workspace's address there, so that it can be opened in another tab. */
  inspectHref?: (target: InspectTarget, fromReport?: string) => string
  /** Goes to the Audit log, narrowed to a workspace. */
  onShowWorkspaceAudit?: (workspaceId: string) => void
  /** The Audit log's address narrowed to a workspace, so that it can be opened in another tab. */
  workspaceAuditHref?: (workspaceId: string) => string
}

/**
 * The deployment's admin area, a part at a time, for its admins alone. Where there is room for a
 * sidebar the parts are listed there in place of the app's own (`AdminSidebar`, which the frame
 * draws), and the page is the one that is showing, the Overview where none is named. On a narrow
 * screen the list of the parts is the page, and a part is gone into from it, with the way back at
 * the start of its header. The admin capability and what waits for an admin are above it
 * (`AdminProvider`, `AdminSummaryProvider`), held for the visit, so that what an admin does in it
 * is one session in the audit log.
 */
export const AdminPane = ({
  section, onSectionChange, sectionHref, audit, report, onOpenReport, reportHref, directory, onDirectoryListChange, onInspect, inspectHref,
  onShowWorkspaceAudit, workspaceAuditHref,
}: AdminPaneProps) => {
  const narrow = useNarrowScreen()
  const admin = useIsAdmin()
  const reportsShown = useFeedbackReportsShown()
  const { summary } = useAdminSummary()
  // Why each account or workspace was opened in this visit, by `reasonKey()`: asked once for
  // each, and again for one opened from a feedback report.
  const [reasons, setReasons] = useState<ReadonlyMap<string, string>>(new Map())
  // What the Reports part is narrowed to, kept here as the part is left by a report's ways out
  // and come back to: the filters last for the visit. It is set from here when the part is come
  // to for the reports nobody holds.
  const [reportsFilter, setReportsFilter] = useState<ReportFilter>()
  // What is written and not sent in each report's thread, kept here as the Reports part is left
  // by a report's ways to an account, a workspace and the Audit log, and let go of with the page.
  const [reportDrafts] = useState(createReportDrafts)
  useEffect(() => reportDrafts.clear, [reportDrafts])
  // The report an account or a workspace was last opened from here, which the address names
  // too: kept so that it is not read again for what is opened in this tab.
  const [inspectedFrom, setInspectedFrom] = useState<AdminFeedbackReport>()

  const shown = narrow ? section : (section ?? FIRST_ADMIN_SECTION)
  const info = shown && adminSectionInfo(shown)
  useDocumentTitle(info ? `${info.label} · Admin` : 'Admin')

  if (admin === false) {
    return (
      <PageLayout header={<h1 className="flex h-(--control-size) items-center px-(--control-pad) text-(length:--control-text) font-medium text-kumo-default">Admin</h1>}>
        <p className="mx-auto w-full max-w-3xl px-5 pt-4 text-base text-kumo-subtle">Only this deployment’s admins can open this page.</p>
      </PageLayout>
    )
  }

  const open = (next: AdminSection, wants?: 'unassigned') => {
    // Narrowed to the status they share where they share one, as the list holds closed reports too.
    if (next === 'reports' && wants === 'unassigned') setReportsFilter({ unassigned: true, ...(summary.unassigned?.status && { status: summary.unassigned.status }) })
    onSectionChange(next)
  }

  const parts: Record<AdminSection, () => ReactNode> = {
    overview: () => <AdminOverview onOpen={open} sectionHref={sectionHref} />,
    reports: () => (
      <AdminReportSettings
        reportId={report}
        onOpenReport={onOpenReport}
        reportHref={reportHref}
        initialFilter={reportsFilter}
        onFilterChange={setReportsFilter}
        onShowWorkspaceAudit={onShowWorkspaceAudit}
        workspaceAuditHref={workspaceAuditHref}
        onInspect={(target, from) => {
          setInspectedFrom(from)
          onInspect(target, from.id)
        }}
        inspectHref={inspectHref && ((target, from) => inspectHref(target, from.id))}
        // The people are the listing the part opens on.
        onFindAccount={() => onSectionChange('directory')}
        findAccountHref={sectionHref?.('directory')}
        drafts={reportDrafts}
      />
    ),
    directory: () => (
      <AdminDirectory
        list={directory.list}
        onListChange={onDirectoryListChange}
        target={directory.target}
        onOpen={onInspect}
        targetHref={inspectHref}
        reasons={reasons}
        onReason={(target, reason) => setReasons((given) => new Map(given).set(reasonKey(target, directory.report), reason))}
        reportId={directory.report}
        knownReport={inspectedFrom}
        onShowWorkspaceAudit={onShowWorkspaceAudit}
        workspaceAuditHref={workspaceAuditHref}
      />
    ),
    branding: () => <AdminBrandingSettings />,
    'sign-up': () => <AdminSignUpSettings />,
    services: () => <AdminServiceSettings />,
    agents: () => <AdminAgentSettings />,
    models: () => <AdminModelSettings />,
    audit: () => <AdminAuditSettings {...audit} />,
    access: () => <AdminInspectionSettings onOpenWorkspace={(workspace) => onInspect({ workspace })} workspaceHref={inspectHref && ((workspace) => inspectHref({ workspace }))} />,
    updates: () => <AdminUpdateSettings />,
  }

  // What the page is, which its header says and nothing under it repeats: the part that is
  // showing, or the admin area, where the page is the list of its parts.
  const Glyph = info?.icon ?? SecurityCheckIcon
  const name = (
    // The one bubble from part to part, which grows or shrinks to the next one's name.
    <HeaderBubble name="admin">
      <h1 className="flex h-(--control-size) items-center gap-2 rounded-full bg-kumo-base pr-(--control-pad) pl-(--control-pad-icon) text-(length:--control-text) font-medium text-kumo-default ring-1 ring-kumo-line [&>svg]:size-[1.125em]">
        <Glyph aria-hidden="true" />
        {info?.label ?? 'Admin'}
      </h1>
    </HeaderBubble>
  )

  return (
    <PageLayout
      header={narrow && info
        ? (
            // Gone into from the list, which the way back is to, before what it is.
            <nav aria-label="Breadcrumb" className="flex items-center gap-1.5">
              <HeaderBubble>
                <Button icon={ArrowLeft01Icon} aria-label="Back to Admin" onClick={() => onSectionChange(undefined)} />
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
              {admin ? parts[info.id]() : <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading…</p>}
            </div>
          )
        : (
            <SettingsMenu
              title="Admin"
              groups={adminNavGroups(adminNavState(summary, reportsShown), sectionHref)}
              onSelect={(id) => {
                // The ids are the parts' own, which the block knows only as strings.
                if (isAdminSection(id)) open(id)
              }}
            />
          )}
    </PageLayout>
  )
}
