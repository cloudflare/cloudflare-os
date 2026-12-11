import type { AdminSettingsView } from '@gadgets/workshop-shared/api'

/** How long feedback reports are kept, as a settings view carries it. */
export type ReportRetention = NonNullable<AdminSettingsView['feedbackReportRetentionDays']>

/**
 * The feedback reports' retention a settings view carries, or null when it lacks it or holds it
 * malformed. A backend with no feedback report store, or whose FEEDBACK_REPORTS is off, sends none, and
 * refuses the methods the Reports tab calls, so null means the deployment has no Reports tab.
 */
export const reportRetentionOf = (view: Partial<AdminSettingsView>): ReportRetention | null => {
  const retention: unknown = view.feedbackReportRetentionDays
  if (typeof retention !== 'object' || retention === null) return null
  const { effective, chosen, min } = retention as Record<string, unknown>
  if (![effective, chosen, min].every((days) => typeof days === 'number')) return null
  return view.feedbackReportRetentionDays!
}
