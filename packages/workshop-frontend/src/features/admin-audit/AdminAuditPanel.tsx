import { useEffect, useId, useRef, useState } from 'react'
import { Button, Loader, Select, Table, useKumoToastManager } from '@cloudflare/kumo'
import { ArrowsClockwise } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import { ADMIN_WORKSPACE_ACCESS_LEVELS, MAX_ADMIN_AUDIT_RETENTION_DAYS } from '@gadgets/workshop-shared/api'
import type { AdminApi, AdminAuditStats, AdminContentRequest, AdminWorkspaceAccess } from '@gadgets/workshop-shared/api'
import { DurationSetting } from '../../components/DurationSetting'
import { logRpcFailure, rpcFailureDescription } from '../../rpcErrors'
import { ACCESS_LEVEL_NAMES, CONTENT_ABOVE_MAX_HELP, CONTENT_ACCESS_HELP } from './accessNames'
import type { AuditFilter } from './auditFilter'
import { AuditLog } from './AuditLog'
import type { AuditSettings } from './auditSettings'

type AdminAuditPanelProps = {
  admin: RpcStub<AdminApi>
  /** The signed-in admin, by canonical user id, once confirmed: until then a pending request
   * offers Deny rather than Withdraw, since whose it is is not yet known, and, from a backend
   * older than super admins, no Approve. */
  userId: string | undefined
  /** What the server last reported. */
  settings: AuditSettings
  /**
   * Re-reads the settings after a change, so that the panel shows what the server holds. Rejects
   * when the re-read failed.
   */
  onSettingsChanged: () => Promise<void>
  /** The log's filters, which the admin page keeps in its URL. */
  filter: AuditFilter
  onFilterChange: (filter: AuditFilter) => void
  /** Called once a decision on a request settles, with the request as an approval left it: the
   * admin page's other tabs show requests too. */
  onRequestDecided: (approved?: AdminContentRequest) => void
  /** How many decisions on requests have settled anywhere on the admin page: the log and the
   * statistics load again with each, as one made in another tab may settle while this one shows. */
  decisionsSettled: number
}

const CARD = 'bg-kumo-elevated border border-kumo-line rounded-xl p-6'
const ACCESS_LABEL = 'Inspection access'
const RETENTION_LABEL = 'Keep audit records for (days)'
const STATS_DAYS = 7

const NUMBER = new Intl.NumberFormat('en')

// A UTC day (YYYY-MM-DD), named as a date. The stats count UTC days, so it is read in UTC.
const DAY = new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
const dayName = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isNaN(date.getTime()) ? day : DAY.format(date)
}

// The answer to one load of the statistics, for the value of `loads` it answered.
type StatsAnswer = { loads: number } & ({ stats: AdminAuditStats } | { failed: true })

// The window's writes to workspaces. The router can serve this frontend beside a backend older
// than admin writes, whose statistics count none: nothing is shown then, rather than a figure the
// backend never gave.
const Writes = ({ count }: { count: unknown }) => typeof count !== 'number' ? null : (
  <span className="block mt-1">
    {NUMBER.format(count)} {count === 1 ? 'write' : 'writes'}
  </span>
)

// The window's content reads, which `onShow` lists in the log. Left out, as the writes
// are, when the backend's statistics do not count them.
const ContentReads = ({ count, onShow }: { count: unknown; onShow: () => void }) => {
  if (typeof count !== 'number') return null
  const counted = `${NUMBER.format(count)} ${count === 1 ? 'content read' : 'content reads'}`
  return (
    <span className="block">
      <Button
        variant="ghost"
        size="sm"
        className="-ml-2 text-sm"
        aria-label={`${counted}: show only content reads`}
        onClick={onShow}
      >
        {counted}
      </Button>
    </span>
  )
}

const StatsCards = ({ stats, onFilterBy, onShowContentReads }: {
  stats: AdminAuditStats
  onFilterBy: (filter: AuditFilter) => void
  onShowContentReads: () => void
}) => (
  <div className="grid items-start gap-6 lg:grid-cols-2">
    <div className={CARD}>
      <h3 className="text-lg font-semibold text-kumo-strong mb-1">Admin actions, last {stats.days} days</h3>
      <p className="text-sm text-kumo-subtle mb-4">
        <span className="text-2xl font-semibold text-kumo-default tabular-nums">{NUMBER.format(stats.totalEvents)}</span>
        {' '}{stats.totalEvents === 1 ? 'action' : 'actions'}, by UTC day
        <Writes count={stats.writes} />
        <ContentReads count={stats.contentReads} onShow={onShowContentReads} />
      </p>
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.Head>Day</Table.Head>
            <Table.Head className="text-right">Actions</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {stats.byDay.map(({ day, count }) => (
            <Table.Row key={day}>
              <Table.Cell><time dateTime={day}>{dayName(day)}</time></Table.Cell>
              <Table.Cell className="text-right tabular-nums">{NUMBER.format(count)}</Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
    </div>

    <div className={CARD}>
      <h3 className="text-lg font-semibold text-kumo-strong mb-1">Most active admins</h3>
      <p className="text-sm text-kumo-subtle mb-4">
        By actions in the last {stats.days} days. Choose an admin to see only their activity.
      </p>
      {stats.topAdmins.length === 0
        ? <p className="text-sm text-kumo-subtle">No admin activity in this window.</p>
        : (
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Admin</Table.Head>
                <Table.Head className="text-right">Actions</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {stats.topAdmins.map(({ admin, count }) => (
                <Table.Row key={admin}>
                  <Table.Cell className="max-w-0 w-full">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="-ml-2 max-w-full text-base"
                      aria-label={`Show only ${admin}’s activity`}
                      onClick={() => onFilterBy({ admin })}
                    >
                      <span className="truncate">{admin}</span>
                    </Button>
                  </Table.Cell>
                  <Table.Cell className="text-right tabular-nums">{NUMBER.format(count)}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        )}
    </div>
  </div>
)

const accessHelp = ({ chosen, effective, max }: AuditSettings['adminWorkspaceAccess']): string[] => {
  const help = [
    'Whether an admin may inspect a workspace or a user’s account. Metadata shows a workspace’s ' +
      'structure and withholds chat messages, messages queued for an agent, attachments, file ' +
      'contents, commit messages, the arguments of calls queued for an agent, the configuration ' +
      'an agent suggested for a connection, which blueprint a gadget follows, the ids of the ' +
      'blueprints a workspace publishes, and the descriptions and fields of actions, ' +
      'observations and hooks. Titles, file names, commit authors, share links’ notes, blueprint ' +
      'descriptions, and the names and hashes of attachments stay, and can echo content. Of a ' +
      'user’s account, Metadata withholds what each connected account’s gatekeeper says of it ' +
      '(its names, avatar and what it grants) and the ids of the user’s blueprints. Off refuses ' +
      'inspection, and reaches views already open within about a minute.',
    CONTENT_ACCESS_HELP,
  ]
  if (max === 'off') {
    help.push('This deployment’s ADMIN_WORKSPACE_ACCESS_MAX allows no inspection (a value that is ' +
      'not a level counts as off).')
  } else if (max !== 'content') {
    help.push(CONTENT_ABOVE_MAX_HELP)
  }
  if (chosen !== effective) {
    help.push(`The level set here is ${ACCESS_LEVEL_NAMES[chosen]}, which that maximum limits to ` +
      `${ACCESS_LEVEL_NAMES[effective]}. Choose ${ACCESS_LEVEL_NAMES[effective]} to set it here, ` +
      'so that a higher maximum does not raise it.')
  }
  return help
}

const accessRank = (level: AdminWorkspaceAccess) => ADMIN_WORKSPACE_ACCESS_LEVELS.indexOf(level)

/**
 * The admin Audit tab: what the deployment-wide admin audit log holds for the last week, the log
 * itself, filtered and a page at a time, and the settings that bound admin access to workspaces and
 * users' accounts, and the log's retention.
 */
export const AdminAuditPanel = ({ admin, userId, settings, onSettingsChanged, filter, onFilterChange, onRequestDecided, decisionsSettled }: AdminAuditPanelProps) => {
  const toasts = useKumoToastManager()
  // Each load is one value of `loads`; a new one supersedes those before it.
  const [reloads, setLoads] = useState(0)
  const loads = reloads + decisionsSettled
  const [statsAnswer, setStatsAnswer] = useState<StatsAnswer | null>(null)
  const [savingAccess, setSavingAccess] = useState(false)
  const activityHeading = useId()
  const logHeading = useId()
  const { adminWorkspaceAccess: access, adminAuditRetentionDays: retention } = settings

  useEffect(() => {
    let current = true
    admin.getAdminAuditStats({ days: STATS_DAYS }).then(
      (stats) => { if (current) setStatsAnswer({ loads, stats }) },
      (err: unknown) => {
        if (!current) return
        logRpcFailure('Failed to load the admin audit statistics:', err)
        setStatsAnswer({ loads, failed: true })
      },
    )
    return () => { current = false }
  }, [admin, loads])

  // Shown statistics stay until the load that replaces them answers.
  const stats = statsAnswer !== null && 'stats' in statsAnswer ? statsAnswer.stats : null
  const refreshing = statsAnswer?.loads !== loads
  const statsFailed = statsAnswer !== null && 'failed' in statsAnswer && !refreshing
  const reload = () => setLoads((n) => n + 1)
  // Each settings change is one value of this, which sends the log back to its newest page.
  const [changes, setChanges] = useState(0)

  // The access select is disabled while its change is in flight, and a browser takes focus from a
  // control that becomes disabled without giving it back. So its trigger gets focus again once the
  // change settles, unless focus has gone elsewhere since. The trigger, not the control focused
  // when the change began: a choice by keyboard is made from an option of the popup, which is gone
  // by then. Kumo's Select hands out no ref to its trigger, so it is found through this wrapper.
  // The Select enables its trigger in a render of its own that follows this effect, so focus waits
  // for that render: a browser doesn't focus a disabled button.
  const accessField = useRef<HTMLDivElement>(null)
  const refocusAccess = useRef(false)
  useEffect(() => {
    if (savingAccess || !refocusAccess.current) return
    refocusAccess.current = false
    queueMicrotask(() => {
      if (document.activeElement === document.body) {
        accessField.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus()
      }
    })
  }, [savingAccess])

  const reportFailure = (title: string, err: unknown) => {
    logRpcFailure(`${title}:`, err)
    toasts.add({ title, description: rpcFailureDescription(err), variant: 'error' })
  }

  // Resolves whether `op` went through and the settings were re-read after it. Once it went
  // through, the log is loaded again so that the change's own record shows.
  const change = async (failureTitle: string, op: () => Promise<unknown>): Promise<boolean> => {
    try {
      await op()
    } catch (err) {
      reportFailure(failureTitle, err)
      return false
    }
    reload()
    setChanges((n) => n + 1)
    try {
      await onSettingsChanged()
      return true
    } catch (err) {
      reportFailure('Couldn’t reload the admin settings', err)
      return false
    }
  }

  const changeAccess = async (level: AdminWorkspaceAccess) => {
    // Against the stored choice, not the level shown: picking the shown level again while the
    // maximum holds a higher choice down makes it the admins' choice, which a later rise of
    // ADMIN_WORKSPACE_ACCESS_MAX then cannot raise.
    if (level === access.chosen) return
    refocusAccess.current = true
    setSavingAccess(true)
    try {
      await change(`Couldn’t update “${ACCESS_LABEL}”`, () => admin.setAdminWorkspaceAccess(level))
    } finally {
      setSavingAccess(false)
    }
  }

  const filterBy = (added: AuditFilter) => onFilterChange({ ...filter, ...added })
  // Content is exposed only by a call into a workspace, so a Kind other than that goes, and so does
  // the Action, as most actions, a workspace's own included, never return content, as does Pending
  // requests only, whose records expose nothing. The other filters stay.
  const showContentReads = () => {
    const { kind, method: _method, ...kept } = filter
    onFilterChange({ ...kept, ...(kind === 'workspace' && { kind }), pending: undefined, exposed: 'content' })
  }

  return (
    <div className="space-y-6">
      <section className="space-y-6" aria-labelledby={activityHeading}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h2 id={activityHeading} className="text-lg font-semibold text-kumo-strong">Admin activity</h2>
            <p className="text-sm text-kumo-subtle mt-0.5">
              Every change an admin makes to the deployment&rsquo;s settings, every admin call into a
              workspace or a user&rsquo;s account, every admin write to a workspace and every step of
              admins&rsquo; access to a workspace&rsquo;s content without its owner, kept for{' '}
              {NUMBER.format(retention.effective)} days. The log records what admins do: a grant a
              workspace&rsquo;s owner gives is the owner&rsquo;s own record, not kept here,
              and shown on the feedback report it came with.
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            icon={ArrowsClockwise}
            loading={refreshing && stats !== null}
            disabled={refreshing}
            onClick={reload}
          >
            Refresh
          </Button>
        </div>

        {stats === null && !statsFailed && (
          <div className="flex justify-center py-16">
            <Loader size="lg" />
          </div>
        )}
        {statsFailed && (
          <div className={`${CARD} text-center`}>
            <p role="alert" className="text-sm text-kumo-danger">Couldn’t load the admin audit statistics.</p>
            <Button variant="secondary" size="sm" className="mt-3" onClick={reload}>Retry</Button>
          </div>
        )}
        {stats !== null && !statsFailed && <StatsCards stats={stats} onFilterBy={filterBy} onShowContentReads={showContentReads} />}

        <section className={CARD} aria-labelledby={logHeading}>
          <h3 id={logHeading} className="text-lg font-semibold text-kumo-strong mb-4">Activity log</h3>
          <AuditLog
            admin={admin}
            userId={userId}
            filter={filter}
            onFilterChange={onFilterChange}
            onDecided={(approved) => {
              reload()
              onRequestDecided(approved)
            }}
            // Below Content a request and an approval are refused.
            contentLevel={access.effective === 'content'}
            superAdmin={settings.superAdmin}
            adminSuggestions={stats?.topAdmins.map(({ admin: name }) => name) ?? []}
            reloads={loads}
            restarts={changes}
          />
        </section>
      </section>

      <div className={CARD}>
        <h2 className="text-lg font-semibold text-kumo-strong mb-4">{ACCESS_LABEL}</h2>
        <div ref={accessField}>
          <Select<AdminWorkspaceAccess>
            label="Access level"
            value={access.effective}
            disabled={savingAccess}
            onValueChange={(level) => { if (level !== null) void changeAccess(level) }}
            renderValue={(level) => ACCESS_LEVEL_NAMES[level]}
            description={(
              <span className="block space-y-1">
                {accessHelp(access).map((text) => <span key={text} className="block">{text}</span>)}
              </span>
            )}
          >
            {ADMIN_WORKSPACE_ACCESS_LEVELS.map((level) => (
              <Select.Option key={level} value={level} disabled={accessRank(level) > accessRank(access.max)}>
                {ACCESS_LEVEL_NAMES[level]}
              </Select.Option>
            ))}
          </Select>
        </div>
      </div>

      <div className={CARD}>
        <h2 className="text-lg font-semibold text-kumo-strong mb-4">Audit retention</h2>
        {retention.chosen < retention.min && (
          <p className="text-sm text-kumo-subtle mb-4">
            The retention set here is {NUMBER.format(retention.chosen)} days, so this
            deployment&rsquo;s minimum of {NUMBER.format(retention.min)} days is what holds it up. If
            a deploy lowers or removes ADMIN_AUDIT_RETENTION_MIN_DAYS, as a deploy tool that writes
            the backend&rsquo;s variables without it does, {NUMBER.format(retention.chosen)} days
            applies again. To keep a retention either way, type the number of days and save it, even
            the minimum.
          </p>
        )}
        <div className="max-w-md">
          <DurationSetting
            label={RETENTION_LABEL}
            help={
              'How long the admin audit log keeps a record. This deployment keeps at least ' +
              `${NUMBER.format(retention.min)} days, which its ADMIN_AUDIT_RETENTION_MIN_DAYS variable sets.`
            }
            unit="days"
            min={retention.min}
            max={MAX_ADMIN_AUDIT_RETENTION_DAYS}
            value={retention.effective}
            onSave={(days) =>
              change(`Couldn’t update “${RETENTION_LABEL}”`, () => admin.setAdminAuditRetentionDays(days))}
          />
        </div>
      </div>
    </div>
  )
}
