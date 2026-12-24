import { useEffect, useState } from 'react'
import { RefreshCwIcon } from '@/components/icons'
import type { AdminAuditStats } from '@gadgets/workshop-shared/api'
import { Button, SettingsGroup } from '@gadgets/ui'
import { useApi } from '@/rpc/ApiContext'
import { messageOf } from '../useAttempt'
import type { AdminCapability } from './AdminContext'
import { AdminSettingsStatus } from './AdminSettingsStatus'
import { withContentReads, type AuditFilter } from './audit/auditFilter'
import { AuditLog } from './audit/AuditLog'
import { auditSettingsOf, type AuditSettings } from './audit/auditSettings'
import { AuditStats } from './audit/AuditStats'
import { useAdminSummary } from './AdminSummary'
import { useAdminSettings } from './useAdminSettings'

// The days the statistics are of.
const STATS_DAYS = 7

const NUMBER = new Intl.NumberFormat('en')

// The answer to one load of the statistics, for the load it answered.
type StatsAnswer = { loads: number } & ({ stats: AdminAuditStats } | { failed: string })

export type AdminAuditSettingsProps = {
  /** What the log is narrowed to, which the address holds. */
  filter: AuditFilter
  /** The log was narrowed another way, from its filter menu, a record or the week's figures. */
  onFilterChange: (filter: AuditFilter) => void
}

type AuditPartsProps = AdminAuditSettingsProps & {
  admin: AdminCapability
  settings: AuditSettings
}

const AuditParts = ({ admin, settings, filter, onFilterChange }: AuditPartsProps) => {
  const { user } = useApi()
  const { refresh } = useAdminSummary()
  // Each load is one of these; a new one replaces those before it (Refresh).
  const [loads, setLoads] = useState(0)
  const [statsAnswer, setStatsAnswer] = useState<StatsAnswer>()
  const { adminWorkspaceAccess: access, adminAuditRetentionDays: retention } = settings

  useEffect(() => {
    let current = true
    admin.getAdminAuditStats({ days: STATS_DAYS }).then(
      (stats) => {
        if (current) setStatsAnswer({ loads, stats })
      },
      (error) => {
        if (current) setStatsAnswer({ loads, failed: messageOf(error) })
      },
    )
    return () => {
      current = false
    }
  }, [admin, loads])

  // What is shown stays until the load that replaces it answers.
  const stats = statsAnswer && 'stats' in statsAnswer ? statsAnswer.stats : undefined
  const refreshing = statsAnswer?.loads !== loads
  const statsFailed = statsAnswer && 'failed' in statsAnswer && !refreshing ? statsAnswer.failed : undefined
  const reload = () => setLoads((count) => count + 1)

  return (
    <>
      <SettingsGroup
        title="Admin activity"
        description={`Every setting an admin changed, everything an admin opened in a workspace or an account, every change an admin made to a workspace, and every step of a request to read a workspace’s content, kept for ${NUMBER.format(retention.effective)} days. A change is recorded before it is made, so one that then failed is listed too. A grant a workspace’s owner gives is the owner’s own record, not kept here.`}
        action={<Button icon={RefreshCwIcon} disabled={refreshing} onClick={reload}>Refresh</Button>}
        plain
      >
        {stats === undefined && statsFailed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading what admins did this week…</p>}
        {statsFailed !== undefined && (
          <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
            Couldn’t load what admins did this week: {statsFailed}
            <Button variant="ghost" onClick={reload}>Try again</Button>
          </p>
        )}
        {stats !== undefined && statsFailed === undefined && (
          <AuditStats
            stats={stats}
            onFilterByAdmin={(name) => onFilterChange({ ...filter, admin: name })}
            onShowContentReads={() => onFilterChange(withContentReads(filter))}
          />
        )}
      </SettingsGroup>
      <SettingsGroup title="Activity log" plain>
        <AuditLog
          admin={admin}
          userId={user.id}
          // Below Content a request and an approval are refused.
          contentLevel={access.effective === 'content'}
          superAdmin={settings.superAdmin}
          // A request decided here no longer waits, which the ways to the parts say too.
          onDecided={() => {
            reload()
            refresh()
          }}
          filter={filter}
          onFilterChange={onFilterChange}
          admins={stats?.topAdmins.map(({ admin: name }) => name) ?? []}
          reloads={loads}
          restarts={0}
        />
      </SettingsGroup>
    </>
  )
}

/**
 * What the deployment's admins have done: what the audit log holds for the last week, and the
 * log itself, narrowed and a page at a time. What bounds it (how far an admin may look, and how
 * long a record is kept) is in the Admin access part. What the log is narrowed to is its caller's
 * to keep, which is the address, so that a narrowed log can be linked. A backend older than the
 * audit log has none of it, which is said in its place.
 */
export const AdminAuditSettings = ({ filter, onFilterChange }: AdminAuditSettingsProps) => {
  const { admin, state } = useAdminSettings()
  return (
    <AdminSettingsStatus state={state}>
      {(view) => {
        const settings = auditSettingsOf(view)
        if (!settings) return <p className="px-5 text-base text-kumo-subtle">This deployment’s backend has no admin audit log yet. It comes with an update of the backend.</p>
        // Between connections, until the new one's capability is there.
        if (!admin) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading…</p>
        return <AuditParts admin={admin} settings={settings} filter={filter} onFilterChange={onFilterChange} />
      }}
    </AdminSettingsStatus>
  )
}
