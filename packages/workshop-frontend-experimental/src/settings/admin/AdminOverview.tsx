import { useEffect, useState } from 'react'
import { ArrowRight01Icon, type Icon } from '@/components/icons'
import type { AdminAuditStats, ServerConfig } from '@gadgets/workshop-shared/api'
import { Button, LinkButton, SettingRow, SettingsGroup } from '@gadgets/ui'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { useServerConfig } from '@/rpc/serverConfig'
import { useAdmin } from './AdminContext'
import { adminSectionInfo, type AdminSection } from './adminSections'
import { useAdminSummary, type AdminSummary, type SummaryPart } from './AdminSummary'
import { auditSettingsOf } from './audit/auditSettings'
import { ACCESS_LEVEL_NAMES } from './audit/auditText'
import { attentionOf, type Attention } from './overviewText'

// The days the figures are of, as the Audit log's are.
const STATS_DAYS = 7

const NUMBER = new Intl.NumberFormat('en')

// As many admins as the audit log ranks (`AdminAuditStats.topAdmins`): a ranking that long may
// leave others out, so it counts the admins who were active only while it is shorter.
const ADMINS_RANKED = 10

// How people sign in, as the deployment's own configuration has it.
const signIn = ({ authMode, authVendors, passwordAuthEnabled }: ServerConfig) => {
  if (authMode === 'cfAccess') return 'Cloudflare Access'
  const ways = [...authVendors.map(({ displayName }) => displayName), ...(passwordAuthEnabled ? ['a password'] : [])]
  if (ways.length === 0) return 'No way is turned on'
  const said = new Intl.ListFormat('en', { type: 'disjunction' }).format(ways)
  return said.charAt(0).toUpperCase() + said.slice(1)
}

export type AdminOverviewProps = {
  /** Goes to a part, for what is said to wait there: the reports nobody holds, where it is those. */
  onOpen: (section: AdminSection, wants?: 'unassigned') => void
  /** A part's address, so that it can be opened in another tab. */
  sectionHref?: (section: AdminSection) => string
}

/** One thing that waits for an admin, as a line that goes to where it is dealt with. */
const AttentionRow = ({ item, icon: Glyph, href, onOpen }: { item: Attention; icon: Icon; href?: string; onOpen: () => void }) => (
  <LinkButton href={href} onClick={onOpen} className="group flex w-full cursor-pointer items-center gap-3 border-t border-kumo-line py-3.5 text-left first:border-t-0">
    <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-kumo-brand/15 text-kumo-brand">
      <Glyph aria-hidden="true" className="size-[1.125em]" />
    </span>
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 leading-snug">
      <span className="font-medium wrap-anywhere text-kumo-default decoration-kumo-line underline-offset-2 group-hover:underline">{item.title}</span>
      {item.detail && <span className="text-sm wrap-anywhere text-kumo-subtle">{item.detail}</span>}
    </span>
    <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3 shrink-0 text-kumo-subtle" />
  </LinkButton>
)

/** A figure of the last days, with what it counts under it, which goes to where it is listed. `orMore` where the count is only the least it can be. */
const Figure = ({ count, orMore = false, of, href, onOpen }: { count: number | undefined; orMore?: boolean; of: string; href?: string; onOpen: () => void }) => (
  <LinkButton href={href} onClick={onOpen} className="flex cursor-pointer flex-col rounded-3xl bg-kumo-tint px-5 py-4 text-left hover:bg-kumo-contrast/5">
    <span className="text-2xl font-medium text-kumo-default tabular-nums">{count === undefined ? '–' : `${NUMBER.format(count)}${orMore ? '+' : ''}`}</span>
    <span className="text-sm text-kumo-subtle">{of}</span>
  </LinkButton>
)

// What the list of what waits is drawn from, by what each is called where it could not be read.
const WAITING_PARTS: [SummaryPart, string][] = [['pending', 'requests to read content'], ['unassigned', 'feedback reports'], ['update', 'updates']]

// Whether everything the list of what waits is drawn from has answered: read, or failed to be.
const settled = (summary: AdminSummary, unread: ReadonlySet<SummaryPart>, reports: boolean) =>
  WAITING_PARTS.every(([part]) => summary[part] !== undefined || unread.has(part) || (part === 'unassigned' && !reports))

/**
 * Where the admin area opens: what waits for an admin now (feedback reports nobody has taken,
 * requests to read a workspace's content, a newer release, a deployment changed outside the
 * deploy flow), each a line that goes to where it is dealt with; what admins did in the last
 * week; and how the deployment is set up where its settings cannot change it (who its admins
 * are, how people sign in, how far admins may look and whether they may change a workspace), so
 * that its limits are seen before one is met.
 */
export const AdminOverview = ({ onOpen, sectionHref }: AdminOverviewProps) => {
  const admin = useAdmin()
  const { summary, unread, refresh } = useAdminSummary()
  const config = useServerConfig()
  const [stats, setStats] = useState<AdminAuditStats>()
  const reports = useFeedbackReportsShown()

  useEffect(() => {
    if (!admin) return
    let current = true
    // Left unsaid where it could not be read: an older backend has no audit log.
    admin.getAdminAuditStats({ days: STATS_DAYS }).then((read) => {
      if (current) setStats(read)
    }, () => {})
    return () => {
      current = false
    }
  }, [admin])

  const waiting = attentionOf(summary, summary.settings?.superAdmin)
  // What could not be checked for something that waits, which is not the same as nothing waiting there.
  const unchecked = WAITING_PARTS.filter(([part]) => unread.has(part) && (part !== 'unassigned' || reports)).map(([, name]) => name)
  const { settings, update } = summary
  // A backend older than the audit log says nothing of how far admins may look.
  const access = settings && auditSettingsOf(settings)?.adminWorkspaceAccess
  return (
    <>
      <SettingsGroup title="Needs attention">
        {waiting.length > 0
          ? waiting.map((item) => (
              <AttentionRow key={item.section} item={item} icon={adminSectionInfo(item.section).icon} href={sectionHref?.(item.section)} onOpen={() => onOpen(item.section, item.wants)} />
            ))
          : unchecked.length === 0 && <p className="py-4 text-kumo-subtle">{settled(summary, unread, reports) ? 'Nothing needs you right now.' : 'Checking what needs you…'}</p>}
        {unchecked.length > 0 && (
          <p role="status" className="flex flex-wrap items-center gap-3 border-t border-kumo-line py-4 text-kumo-subtle first:border-t-0">
            Couldn’t check {new Intl.ListFormat('en', { type: 'conjunction' }).format(unchecked)}.
            <Button variant="ghost" onClick={refresh}>Try again</Button>
          </p>
        )}
      </SettingsGroup>
      <SettingsGroup title={`Last ${STATS_DAYS} days`} plain>
        <div className="@container">
        <div className="grid gap-3 @md:grid-cols-3">
          <Figure count={stats?.totalEvents} of={stats?.totalEvents === 1 ? 'admin action' : 'admin actions'} href={sectionHref?.('audit')} onOpen={() => onOpen('audit')} />
          <Figure count={stats?.contentReads} of={stats?.contentReads === 1 ? 'read of a workspace’s content' : 'reads of a workspace’s content'} href={sectionHref?.('audit')} onOpen={() => onOpen('audit')} />
          <Figure count={stats?.topAdmins.length} orMore={stats !== undefined && stats.topAdmins.length >= ADMINS_RANKED} of={stats?.topAdmins.length === 1 ? 'admin active' : 'admins active'} href={sectionHref?.('audit')} onOpen={() => onOpen('audit')} />
        </div>
        </div>
      </SettingsGroup>
      <SettingsGroup title="This deployment" description="Set in the deployment’s configuration, so that an admin’s session can’t change it.">
        <>
          {update && (
            <SettingRow title="Release">
              <span className="max-w-full truncate font-mono text-sm text-kumo-default select-all">{update.currentReleaseId}</span>
            </SettingRow>
          )}
          {config && (
            <SettingRow title="Sign-in">
              <span className="text-kumo-default">{signIn(config)}</span>
            </SettingRow>
          )}
          {settings && (
            <>
              {/* A backend older than these says none of the three. */}
              {Array.isArray(settings.admins) && (
                <SettingRow title="Admins">
                  <span className="text-right wrap-anywhere text-kumo-default">{settings.admins.join(', ') || 'None'}</span>
                </SettingRow>
              )}
              {Array.isArray(settings.superAdmins) && (
                <SettingRow title="Super admins" description="They approve requests to read a workspace’s content.">
                  <span className="text-right wrap-anywhere text-kumo-default">{settings.superAdmins.join(', ') || 'None'}</span>
                </SettingRow>
              )}
              <SettingRow title="You" description={settings.superAdmin ? undefined : 'You can ask to read a workspace’s content, and deny a request.'}>
                <span className="text-kumo-default">{settings.superAdmin ? 'Super admin' : 'Admin'}</span>
              </SettingRow>
              {typeof settings.adminWorkspaceWrites === 'boolean' && (
                <SettingRow title="Admin changes to workspaces" description="Stopping an agent’s turn, and restarting a workspace.">
                  <span className="text-kumo-default">{settings.adminWorkspaceWrites ? 'On' : 'Off'}</span>
                </SettingRow>
              )}
              {access && (
                <SettingRow title="The most admins may see" description="Of other people’s workspaces and accounts. The level in force is set under Admin access.">
                  <span className="text-kumo-default">{ACCESS_LEVEL_NAMES[access.max]}</span>
                </SettingRow>
              )}
              <SettingRow title="Models">
                <span className="text-kumo-default">{settings.gatewayModels ? 'Through AI Gateway' : 'Each person adds their own'}</span>
              </SettingRow>
            </>
          )}
          {!update && !config && !settings && <p role="status" className="py-4 text-kumo-subtle">Loading…</p>}
        </>
      </SettingsGroup>
    </>
  )
}
