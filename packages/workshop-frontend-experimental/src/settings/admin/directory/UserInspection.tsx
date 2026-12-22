import { useState } from 'react'
import type { AdminSettingsView, AdminUserConnectedAccount, AdminUserSession, AdminUserWorkspace } from '@gadgets/workshop-shared/api'
import { ArrowRight01Icon } from '@/components/icons'
import { Avatar, LinkButton, ListGroup, SettingRow, SettingsCard, SettingsGroup, Tabs, Tag, type TabsTab } from '@gadgets/ui'
import { useNow } from '@/hooks/useNow'
import type { AdminCapability } from '../AdminContext'
import { accountFigures, accountWorkspaceFacts, countOf, vendorName } from './directoryText'
import { Facts } from './Facts'
import { Figures } from './Figures'
import { InspectionHeader } from './InspectionHeader'
import type { InspectTarget } from './inspectTarget'
import { useInspection } from './useInspection'
import { useViewRead } from './useViewRead'
import { ViewAnswer } from './ViewAnswer'
import { ViewEnded } from './ViewEnded'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

const openUser = (admin: AdminCapability, userId: string, reason: string) => admin.inspectUser(userId, reason)

type Tab = 'summary' | 'workspaces' | 'connections' | 'sessions'

const TABS: TabsTab<Tab>[] = [
  { value: 'summary', label: 'Summary' },
  { value: 'workspaces', label: 'Workspaces' },
  { value: 'connections', label: 'Connections' },
  { value: 'sessions', label: 'Sessions' },
]

const ROW = 'flex flex-col gap-1 rounded-2xl px-4 py-3 text-base'

const WorkspaceRow = ({ workspace, now, href, onOpen }: { workspace: AdminUserWorkspace; now: number; href?: string; onOpen: () => void }) => (
  <li>
    <LinkButton href={href} onClick={onOpen} className="flex w-full items-center gap-3 rounded-2xl px-4 py-3 text-left text-base hover:bg-kumo-contrast/5 focus-visible:bg-kumo-contrast/5">
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate font-medium text-kumo-default">{workspace.title || 'Untitled'}</span>
        <Facts facts={accountWorkspaceFacts(workspace, now)} />
      </span>
      <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3 shrink-0 text-kumo-subtle" />
    </LinkButton>
  </li>
)

const WorkspaceList = ({ title, workspaces, now, onOpen, targetHref }: { title: string; workspaces: AdminUserWorkspace[]; now: number } & Pick<UserInspectionProps, 'onOpen' | 'targetHref'>) => (
  <SettingsGroup title={title} plain>
    <ListGroup label={title}>
      <ul className="flex flex-col">
        {workspaces.map((workspace) => (
          <WorkspaceRow key={workspace.id} workspace={workspace} now={now} href={targetHref?.({ workspace: workspace.id })} onOpen={() => onOpen({ workspace: workspace.id }, workspace.title)} />
        ))}
      </ul>
    </ListGroup>
  </SettingsGroup>
)

const AccountRow = ({ account, vendors }: { account: AdminUserConnectedAccount; vendors: AdminSettingsView['resourceVendors'] | undefined }) => (
  <li className={ROW}>
    <span className="truncate font-medium text-kumo-default">{vendorName(vendors, account.vendorId)}</span>
    <Facts facts={[account.autoProvisioned ? 'Made for them without connecting' : 'Connected by them']}>
      {account.credentialsExpired
        ? <Tag className="border-kumo-danger text-kumo-danger">Credentials expired</Tag>
        : account.credentialExpiresAt && <span>Credentials expire {TIME.format(account.credentialExpiresAt)}</span>}
    </Facts>
  </li>
)

const SessionRow = ({ session }: { session: AdminUserSession }) => (
  <li className={ROW}>
    <span className="font-medium text-kumo-default">Started {TIME.format(session.created)}</span>
    <Facts
      facts={[
        session.expiresAt ? `Expires ${TIME.format(session.expiresAt)}` : 'Does not expire',
        ...(session.pendingUntil ? [`Waits for its device until ${TIME.format(session.pendingUntil)}`] : []),
      ]}
    />
  </li>
)

export type UserInspectionProps = {
  admin: AdminCapability
  /** The user's canonical id, as the listing gives it. */
  userId: string
  /** Why it is opened, as given for it. */
  reason: string
  /** Their name as they were listed or linked by, until the account says its own. */
  knownName?: string
  /** The deployment's settings, once read: how its services are named. */
  settings: AdminSettingsView | undefined
  /** Between connections: nothing is opened or asked until the next is up, and what was read stays shown. */
  paused?: boolean
  /** Opens a workspace, by the title it is known by here. */
  onOpen: (target: InspectTarget, name?: string) => void
  targetHref?: (target: InspectTarget) => string
}

/**
 * One user's account as an admin looks into it: what the account itself records, and nothing a
 * service says of a connected account. The view is held for as long as this is shown, and each
 * tab asks it only for what that tab shows, once, the first time it is shown: every call on a
 * view is a record in the audit log. A view that ended says why in the tabs' place, with the way
 * to open another. Whoever renders this keys it by the user.
 */
export const UserInspection = ({ admin, userId, reason, knownName, settings, paused, onOpen, targetHref }: UserInspectionProps) => {
  const now = useNow()
  const { view, ended, shown, reopen } = useInspection(admin, openUser, userId, reason, paused)
  const [tab, setTab] = useState<Tab>('summary')
  // Heads the page, so it is read as the view opens.
  const description = useViewRead(view, (opened) => opened.describe(), true)
  const workspaces = useViewRead(view, (opened) => opened.listWorkspaces(), tab === 'workspaces')
  const accounts = useViewRead(view, (opened) => opened.listConnectedAccounts(), tab === 'connections')
  const sessions = useViewRead(view, (opened) => opened.listSessions(), tab === 'sessions')

  const name = description.answer?.profile.name || knownName || userId
  const vendors = settings?.resourceVendors

  return (
    <div ref={shown} className="contents">
      <InspectionHeader title={name} id={userId} reason={reason} icon={<Avatar name={name} />} />
      {ended
        ? <ViewEnded of="account" failure={ended} onReopen={reopen} />
        : (
            // In from the edge by what brings the tabs' words to where the titles under them start.
            <Tabs value={tab} onValueChange={setTab} tabs={TABS} aria-label="Account" align="start" className="gap-6 px-1">
              <Tabs.Panel value="summary" className="-mx-1 flex flex-col gap-8">
                <ViewAnswer read={description} what="the account" onReopen={reopen}>
                  {(account) => (
                    <>
                      <SettingsCard>
                        <SettingRow title="Joined">
                          <span className="text-kumo-default">{account.created ? DATE.format(account.created) : 'Before this was recorded'}</span>
                        </SettingRow>
                        <SettingRow title="Last signed in" description="To within an hour.">
                          <span className="text-kumo-default">{account.lastLogin ? TIME.format(account.lastLogin) : 'Not since this was recorded'}</span>
                        </SettingRow>
                        <SettingRow title="Deployment admin">
                          <span className="text-kumo-default">{account.isAdmin ? 'Yes' : 'No'}</span>
                        </SettingRow>
                        <SettingRow title="Password" description={account.hasPassword ? undefined : 'They sign in through a service or Cloudflare Access.'}>
                          <span className="text-kumo-default">{account.hasPassword ? 'Has one' : 'None'}</span>
                        </SettingRow>
                        <SettingRow title="This view works until" description="After that, open the account again.">
                          <time dateTime={account.expiresAt.toISOString()} className="text-kumo-default">{TIME.format(account.expiresAt)}</time>
                        </SettingRow>
                      </SettingsCard>
                      <Figures label="What the account holds" figures={accountFigures(account.counts)} />
                    </>
                  )}
                </ViewAnswer>
              </Tabs.Panel>
              <Tabs.Panel value="workspaces" className="-mx-1 flex flex-col gap-8">
                <ViewAnswer read={workspaces} what="the workspaces" onReopen={reopen}>
                  {(listed) => {
                    const owned = listed.filter(({ owner }) => owner === undefined)
                    const shared = listed.filter(({ owner }) => owner !== undefined)
                    return (
                      <>
                        {listed.length === 0 && <p className="px-5 text-base text-kumo-subtle">This account lists no workspaces.</p>}
                        {owned.length > 0 && <WorkspaceList title="Workspaces they own" workspaces={owned} now={now} onOpen={onOpen} targetHref={targetHref} />}
                        {shared.length > 0 && <WorkspaceList title="Workspaces shared with them" workspaces={shared} now={now} onOpen={onOpen} targetHref={targetHref} />}
                      </>
                    )
                  }}
                </ViewAnswer>
              </Tabs.Panel>
              <Tabs.Panel value="connections" className="-mx-1 flex flex-col gap-3">
                <ViewAnswer read={accounts} what="the connected accounts" onReopen={reopen}>
                  {(listed) => listed.length === 0
                    ? <p className="px-5 text-base text-kumo-subtle">This account has connected nothing.</p>
                    : (
                        <ListGroup label="Connected accounts">
                          <ul className="flex flex-col">{listed.map((account) => <AccountRow key={account.id} account={account} vendors={vendors} />)}</ul>
                        </ListGroup>
                      )}
                </ViewAnswer>
              </Tabs.Panel>
              <Tabs.Panel value="sessions" className="-mx-1 flex flex-col gap-3">
                <ViewAnswer read={sessions} what="the sign-in sessions" onReopen={reopen}>
                  {({ total, sessions: listed }) => total === 0
                    ? <p className="px-5 text-base text-kumo-subtle">This account holds no sign-in sessions. One behind Cloudflare Access never does.</p>
                    : (
                        <>
                          <p className="px-5 text-base text-kumo-subtle">
                            {countOf(total, 'sign-in session')}{total > listed.length && `, of which the latest ${listed.length} are listed`}.
                          </p>
                          <ListGroup label="Sign-in sessions">
                            <ul className="flex flex-col">
                              {listed.map((session, index) => <SessionRow key={`${session.created.getTime()}-${index}`} session={session} />)}
                            </ul>
                          </ListGroup>
                        </>
                      )}
                </ViewAnswer>
              </Tabs.Panel>
            </Tabs>
          )}
    </div>
  )
}
