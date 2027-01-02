import { useId, useState } from 'react'
import { ArrowRight01Icon } from '@/components/icons'
import {
  ADMIN_WORKSPACE_ACCESS_LEVELS, MAX_ADMIN_AUDIT_RETENTION_DAYS, MAX_FEEDBACK_REPORT_RETENTION_DAYS, type AdminWorkspaceAccess,
} from '@gadgets/workshop-shared/api'
import { Button, type SaveOutcome, Select, SettingField, SettingRow, SettingsGroup } from '@gadgets/ui'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf, useAttempt } from '../useAttempt'
import type { AdminCapability } from './AdminContext'
import { AdminSettingsStatus } from './AdminSettingsStatus'
import { auditSettingsOf, type AuditSettings } from './audit/auditSettings'
import { ACCESS_LEVEL_NAMES, ACCESS_LEVEL_SHOWS, accessLimits } from './audit/auditText'
import { ContentRequests } from './ContentRequests'
import { reportRetentionOf, type ReportRetention } from './reports/reportRetention'
import { useAdminSettings } from './useAdminSettings'

const NUMBER = new Intl.NumberFormat('en')

const rank = (level: AdminWorkspaceAccess) => ADMIN_WORKSPACE_ACCESS_LEVELS.indexOf(level)

// A retention as typed, kept where it is a whole number of days the deployment allows.
const daysOf = (typed: string, min: number, max: number): { days: number } | { problem: string } => {
  const days = Number(typed.replace(/[\s,]/g, ''))
  return Number.isInteger(days) && days >= min && days <= max
    ? { days }
    : { problem: `Enter a whole number of days from ${NUMBER.format(min)} to ${NUMBER.format(max)}.` }
}

// What a retention's field says under its name: the days the deployment keeps at least, and
// where that minimum is what holds a shorter choice up, that the choice comes back without it.
const retentionHelp = (what: string, { chosen, min }: { chosen: number; min: number }, variable: string, max: number) =>
  chosen < min
    ? `In days${what}. The retention set here is ${NUMBER.format(chosen)} days, so this deployment’s minimum of ${NUMBER.format(min)} days (${variable}) is what holds it up. A deploy that lowers or removes that minimum brings ${NUMBER.format(chosen)} days back. To keep a retention either way, enter it here, even the minimum.`
    : `In days${what}. This deployment keeps at least ${NUMBER.format(min)}, which its ${variable} sets, and at most ${NUMBER.format(max)}.`

/**
 * What an admin sees at each level, a line to a level, opened from the card's own line: more
 * than the setting's own line can say, and wanted only by whoever is about to change it.
 */
const LevelsShown = () => {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <div className="border-t border-kumo-line py-3">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((shown) => !shown)} className="group flex cursor-pointer items-center gap-2 text-sm text-kumo-subtle hover:text-kumo-default">
        <ArrowRight01Icon aria-hidden="true" weight="bold" className={`size-3 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} />
        What each level shows
      </button>
      {open && (
        <dl id={id} className="flex flex-col gap-2 pt-3 ps-5 text-sm">
          {ADMIN_WORKSPACE_ACCESS_LEVELS.map((level) => (
            <div key={level}>
              <dt className="font-medium text-kumo-default">{ACCESS_LEVEL_NAMES[level]}</dt>
              <dd className="text-kumo-subtle">{ACCESS_LEVEL_SHOWS[level]}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

export type AdminInspectionSettingsProps = {
  /** Goes to a workspace a request names, among the people and workspaces. */
  onOpenWorkspace?: (workspaceId: string) => void
  /** That workspace's address there, so that it can be opened in another tab. */
  workspaceHref?: (workspaceId: string) => string
}

type InspectionPartsProps = {
  admin: AdminCapability
  settings: AuditSettings
  /** How long feedback reports are kept, where the deployment takes them. */
  reportRetention: ReportRetention | null
  /** Reads the settings again after a change, so that what the server holds is shown. */
  onSettingsChanged: () => Promise<void>
} & AdminInspectionSettingsProps

const InspectionParts = ({ admin, settings, reportRetention, onSettingsChanged, onOpenWorkspace, workspaceHref }: InspectionPartsProps) => {
  const notice = useConnectionNotice()
  const { problem, attempt } = useAttempt()
  const { adminWorkspaceAccess: access, adminAuditRetentionDays: retention } = settings
  // Each change of the level is one of these, for the requests to be read again: below Content
  // none can be approved.
  const [changes, setChanges] = useState(0)

  const setAccess = (level: AdminWorkspaceAccess) => {
    // Against the level chosen, not the one shown: setting the one shown while the maximum holds a
    // higher choice down makes it the admins' own, which a later rise of the maximum cannot raise.
    if (level === access.chosen) return
    void attempt(`set how far admins may look to ${ACCESS_LEVEL_NAMES[level]}`, async () => {
      await admin.setAdminWorkspaceAccess(level)
      setChanges((count) => count + 1)
      await onSettingsChanged()
    })
  }

  const keepDays = async (typed: string, min: number, max: number, save: (days: number) => Promise<unknown>): Promise<SaveOutcome> => {
    if (notice?.blocked()) return { saved: false }
    const parsed = daysOf(typed, min, max)
    if ('problem' in parsed) return { saved: false, problem: parsed.problem }
    try {
      await save(parsed.days)
      await onSettingsChanged()
      return { saved: true }
    } catch (error) {
      return { saved: false, problem: messageOf(error) }
    }
  }

  const levels = ADMIN_WORKSPACE_ACCESS_LEVELS.filter((level) => rank(level) <= rank(access.max))
  return (
    <>
      {problem && <p role="alert" className="px-5 text-base text-kumo-danger">{problem}</p>}
      <ContentRequests key={changes} admin={admin} contentLevel={access.effective === 'content'} superAdmin={settings.superAdmin} onOpenWorkspace={onOpenWorkspace} workspaceHref={workspaceHref} />
      <SettingsGroup title="How far admins may look">
        <SettingRow
          title="When an admin opens a workspace or an account"
          description={(
            <>
              <span className="block">Metadata shows how it is set up, and none of what is in it.</span>
              {accessLimits(access).map((text) => <span key={text} className="mt-1 block">{text}</span>)}
            </>
          )}
        >
          <Select
            aria-label="How far admins may look"
            value={access.effective}
            // A level above the deployment's maximum cannot be set from here.
            options={levels.map((level) => ({ id: level, label: ACCESS_LEVEL_NAMES[level] }))}
            onValueChange={setAccess}
          />
          {access.chosen !== access.effective && <Button onClick={() => setAccess(access.effective)}>Set here</Button>}
        </SettingRow>
        <LevelsShown />
        <SettingRow title="The most this deployment allows" description="Set in the deployment’s configuration, so that an admin’s session can’t raise it.">
          <span className="text-kumo-default">{ACCESS_LEVEL_NAMES[access.max]}</span>
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="How long records are kept">
        <SettingField
          title="Audit records"
          description={retentionHelp('', retention, 'ADMIN_AUDIT_RETENTION_MIN_DAYS', MAX_ADMIN_AUDIT_RETENTION_DAYS)}
          value={String(retention.effective)}
          onSave={(typed) => keepDays(typed, retention.min, MAX_ADMIN_AUDIT_RETENTION_DAYS, (days) => admin.setAdminAuditRetentionDays(days))}
        />
        {reportRetention && (
          <SettingField
            title="Feedback reports"
            description={retentionHelp(', with each report’s thread and images', reportRetention, 'FEEDBACK_REPORT_RETENTION_MIN_DAYS', MAX_FEEDBACK_REPORT_RETENTION_DAYS)}
            value={String(reportRetention.effective)}
            onSave={(typed) => keepDays(typed, reportRetention.min, MAX_FEEDBACK_REPORT_RETENTION_DAYS, (days) => admin.setFeedbackReportRetentionDays(days))}
          />
        )}
      </SettingsGroup>
    </>
  )
}

/**
 * What admins may see of other people's workspaces and accounts, and for how long what they did
 * is kept: the requests to read a workspace's content that wait for a decision, the level an
 * admin opens a workspace or an account at, and how long the audit log and feedback reports are
 * kept. A backend older than the audit log has none of it, which is said in its place.
 */
export const AdminInspectionSettings = ({ onOpenWorkspace, workspaceHref }: AdminInspectionSettingsProps) => {
  const { admin, state, reload } = useAdminSettings()
  const reportsShown = useFeedbackReportsShown()
  return (
    <AdminSettingsStatus state={state}>
      {(view) => {
        const settings = auditSettingsOf(view)
        if (!settings) return <p className="px-5 text-base text-kumo-subtle">This deployment’s backend has no admin audit log yet. It comes with an update of the backend.</p>
        // Between connections, until the new one's capability is there.
        if (!admin) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading…</p>
        return <InspectionParts admin={admin} settings={settings} reportRetention={reportsShown ? reportRetentionOf(view) : null} onSettingsChanged={reload} onOpenWorkspace={onOpenWorkspace} workspaceHref={workspaceHref} />
      }}
    </AdminSettingsStatus>
  )
}
