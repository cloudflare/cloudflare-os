import { useState } from 'react'
import type { AdminGatekeeperInfo, AdminSettingsView, AdminWorkspaceDescription, AiChatMetadata } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { LinkButton, ListGroup, MemberListItem, SettingRow, SettingsCard, Tabs, Tag, formatActivity, type TabsTab } from '@gadgets/ui'
import { useNow } from '@/hooks/useNow'
import type { AdminCapability } from '../AdminContext'
import { auditSettingsOf } from '../audit/auditSettings'
import { ContentAccess } from './ContentAccess'
import { accessName, chatMarks, connectionFacts, connectionTitle, grantGiver, liveGrant, workspaceFigures, CHAT_MARK_NAMES, type ChatMark } from './directoryText'
import { Facts } from './Facts'
import { Figures } from './Figures'
import { InspectionHeader } from './InspectionHeader'
import type { InspectTarget } from './inspectTarget'
import { useActivityPages } from './useActivityPages'
import { useInspection } from './useInspection'
import { useViewRead } from './useViewRead'
import { ViewAnswer } from './ViewAnswer'
import { ViewEnded } from './ViewEnded'
import { WorkspaceActivity } from './WorkspaceActivity'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

// Opened for metadata, which is what a view is opened for unless content is asked for: nothing
// here reads a workspace's content.
const openWorkspace = (admin: AdminCapability, workspaceId: string, reason: string) => admin.inspectWorkspace(workspaceId, reason)

type Tab = 'summary' | 'chats' | 'connections' | 'sharing' | 'activity'

const TABS: TabsTab<Tab>[] = [
  { value: 'summary', label: 'Summary' },
  { value: 'chats', label: 'Chats' },
  { value: 'connections', label: 'Connections' },
  { value: 'sharing', label: 'Sharing' },
  { value: 'activity', label: 'Activity' },
]

// A link drawn as a button, as the ways out of a part to another are.
const WAY_OUT = 'inline-flex h-(--control-size) items-center rounded-full px-(--control-pad) font-medium text-kumo-default ring-1 ring-kumo-line hover:bg-kumo-tint'

// A name that goes to what it names.
const NAMED = 'cursor-pointer text-kumo-default underline decoration-kumo-line underline-offset-2 hover:decoration-current'

const ROW = 'flex flex-col gap-1 rounded-2xl px-4 py-3 text-base'

const MARK_LOOKS: Record<ChatMark, string | undefined> = {
  working: undefined,
  waiting: 'border-kumo-warning text-kumo-warning',
  failed: 'border-kumo-danger text-kumo-danger',
}

const ChatRow = ({ chat }: { chat: AiChatMetadata }) => (
  <li className={ROW}>
    <span className="truncate font-medium text-kumo-default">{chat.title || 'Untitled chat'}</span>
    <Facts>
      {chatMarks(chat).map((mark) => <Tag key={mark} className={MARK_LOOKS[mark]}>{CHAT_MARK_NAMES[mark]}</Tag>)}
      <time dateTime={chat.lastActive.toISOString()} title={chat.lastActive.toLocaleString()}>{formatActivity(chat.lastActive)}</time>
    </Facts>
  </li>
)

const ConnectionRow = ({ connection, vendors }: { connection: AdminGatekeeperInfo; vendors: AdminSettingsView['resourceVendors'] | undefined }) => (
  <li className={ROW}>
    <span className="truncate font-medium text-kumo-default">{connectionTitle(connection, vendors)}</span>
    <Facts facts={connectionFacts(connection, vendors)} />
  </li>
)

export type WorkspaceInspectionProps = {
  admin: AdminCapability
  workspaceId: string
  /** Why it is opened, as given for it. */
  reason: string
  /** Its title as it was listed or linked by, until it says its own. */
  knownTitle?: string
  /** The deployment's settings, once read: how its services are named, and the level in force. */
  settings: AdminSettingsView | undefined
  /** Between connections: nothing is opened or asked until the next is up, and what was read stays shown. */
  paused?: boolean
  /** Opens an account, by the name it is known by here. */
  onOpen: (target: InspectTarget, name?: string) => void
  targetHref?: (target: InspectTarget) => string
  onShowWorkspaceAudit?: (workspaceId: string) => void
  workspaceAuditHref?: (workspaceId: string) => string
}

/**
 * One workspace as an admin looks into it: how it is set up and how it stands, and none of what
 * is in it. The view is held for as long as this is shown, and each tab asks it only for what
 * that tab shows, once, the first time it is shown: every call on a view is a record in the
 * audit log. What the description says heads the page and is behind three of the tabs, so it is
 * read as the view opens. A view that ended says why in the tabs' place, with the way to open
 * another. Whoever renders this keys it by the workspace.
 */
export const WorkspaceInspection = ({ admin, workspaceId, reason, knownTitle, settings, paused, onOpen, targetHref, onShowWorkspaceAudit, workspaceAuditHref }: WorkspaceInspectionProps) => {
  const now = useNow()
  const { view, ended, shown, reopen } = useInspection(admin, openWorkspace, workspaceId, reason, paused)
  const [tab, setTab] = useState<Tab>('summary')
  // What came of asking to read its content, which outlasts the tab that asks.
  const [asked, setAsked] = useState<string>()
  const description = useViewRead(view, (opened) => opened.describe(), true)
  const diagnostics = useViewRead(view, (opened) => opened.getDiagnostics(), tab === 'summary')
  const chats = useViewRead(view, (opened) => opened.listChats(), tab === 'chats')
  const connections = useViewRead(view, (opened) => opened.listGatekeepers(), tab === 'connections')
  const activity = useActivityPages(view, tab === 'activity')

  const title = description.answer?.title ?? knownTitle
  const vendors = settings?.resourceVendors
  const grantOf = (workspace: AdminWorkspaceDescription) => liveGrant(workspace.grants, now)
  // Whether the deployment lets admins read content at all, below which a grant on record lets
  // nobody. Undefined until the settings are read, and not so on a backend that says nothing of it.
  const contentLevel = settings && auditSettingsOf(settings)?.adminWorkspaceAccess.effective === 'content'

  return (
    <div ref={shown} className="contents">
      <InspectionHeader title={title === undefined ? 'Workspace' : title || 'Untitled workspace'} id={workspaceId} reason={reason} />
      {ended
        ? <ViewEnded of="workspace" failure={ended} onReopen={reopen} />
        : (
            // In from the edge by what brings the tabs' words to where the titles under them start.
            <Tabs value={tab} onValueChange={setTab} tabs={TABS} aria-label="Workspace" align="start" className="gap-6 px-1">
              <Tabs.Panel value="summary" className="-mx-1 flex flex-col gap-8">
                <ViewAnswer read={description} what="the workspace" onReopen={reopen}>
                  {(workspace) => {
                    const grant = grantOf(workspace)
                    return (
                      <SettingsCard>
                        <SettingRow title="Owner" description={<span className="font-mono break-all">{workspace.owner.id}</span>}>
                          <LinkButton href={targetHref?.({ user: workspace.owner.id })} onClick={() => onOpen({ user: workspace.owner.id }, workspace.owner.name)} className={cn(NAMED, 'wrap-anywhere')}>
                            {workspace.owner.name || workspace.owner.id}
                          </LinkButton>
                        </SettingRow>
                        <SettingRow
                          title="What admins can see"
                          description={!grant
                            ? 'How it is set up, and none of what is in it.'
                            : contentLevel === true
                              ? `${grantGiver(grant)}. This page shows how it is set up either way.`
                              // A grant the workspace still lists lets nobody read while the level is lower.
                              : `${grantGiver(grant)}, until ${TIME.format(grant.expiresAt)}${contentLevel === false ? ', but reading a workspace’s content is turned off on this deployment' : ''}.`}
                        >
                          <Tag>{grant && contentLevel === true ? `Content until ${TIME.format(grant.expiresAt)}` : 'Metadata'}</Tag>
                        </SettingRow>
                        <SettingRow title="Restricted data" description={workspace.containsRestrictedData ? 'So every action in it waits for a person’s approval.' : undefined}>
                          <span className="text-kumo-default">{workspace.containsRestrictedData ? 'Has read some' : 'None read'}</span>
                        </SettingRow>
                        <SettingRow title="This view works until" description="After that, open the workspace again.">
                          <time dateTime={workspace.expiresAt.toISOString()} className="text-kumo-default">{TIME.format(workspace.expiresAt)}</time>
                        </SettingRow>
                        {onShowWorkspaceAudit && (
                          <SettingRow title="What admins did here" description="Each time it was opened, and each read made of it.">
                            <LinkButton href={workspaceAuditHref?.(workspaceId)} onClick={() => onShowWorkspaceAudit(workspaceId)} className={WAY_OUT}>Audit records</LinkButton>
                          </SettingRow>
                        )}
                      </SettingsCard>
                    )
                  }}
                </ViewAnswer>
                <ViewAnswer read={diagnostics} what="how it stands" onReopen={reopen}>
                  {(state) => <Figures label="How the workspace stands now" figures={workspaceFigures(state, description.answer)} />}
                </ViewAnswer>
              </Tabs.Panel>
              <Tabs.Panel value="chats" className="-mx-1 flex flex-col gap-3">
                <ViewAnswer read={chats} what="the chats" onReopen={reopen}>
                  {(listed) => listed.length === 0
                    ? <p className="px-5 text-base text-kumo-subtle">This workspace has no chats.</p>
                    : <ListGroup label="Chats"><ul className="flex flex-col">{listed.map((chat) => <ChatRow key={chat.id} chat={chat} />)}</ul></ListGroup>}
                </ViewAnswer>
                {description.answer && (
                  <ContentAccess
                    admin={admin}
                    workspaceId={workspaceId}
                    title={description.answer.title}
                    reason={reason}
                    grant={grantOf(description.answer)}
                    contentLevel={contentLevel}
                    superAdmin={typeof settings?.superAdmin === 'boolean' ? settings.superAdmin : undefined}
                    asked={asked}
                    onAsked={setAsked}
                  />
                )}
              </Tabs.Panel>
              <Tabs.Panel value="connections" className="-mx-1 flex flex-col gap-3">
                <ViewAnswer read={connections} what="the connections" onReopen={reopen}>
                  {(listed) => listed.length === 0
                    ? <p className="px-5 text-base text-kumo-subtle">This workspace has no connections.</p>
                    : (
                        <ListGroup label="Connections">
                          <ul className="flex flex-col">{listed.map((connection) => <ConnectionRow key={connection.id} connection={connection} vendors={vendors} />)}</ul>
                        </ListGroup>
                      )}
                </ViewAnswer>
              </Tabs.Panel>
              <Tabs.Panel value="sharing" className="-mx-1 flex flex-col gap-3">
                <ViewAnswer read={description} what="who it is shared with" onReopen={reopen}>
                  {(workspace) => (
                    <>
                      <ListGroup label="People with access">
                        <MemberListItem name={workspace.owner.name || workspace.owner.id} role="Owner" detail={workspace.owner.name ? workspace.owner.id : undefined} />
                        {workspace.collaborators.map(({ profile, access }) => (
                          <MemberListItem key={profile.id} name={profile.name || profile.id} role={accessName(access)} detail={profile.name ? profile.id : undefined} />
                        ))}
                      </ListGroup>
                      <p className="px-5 text-sm text-kumo-subtle">
                        {workspace.ownerInvitesOnly ? 'Only its owner can invite people to it.' : 'Its owner and anyone who can edit it can invite people to it.'}
                      </p>
                    </>
                  )}
                </ViewAnswer>
              </Tabs.Panel>
              <Tabs.Panel value="activity" className="-mx-1 flex flex-col gap-3">
                <WorkspaceActivity activity={activity} chats={chats.answer} onReopen={reopen} />
              </Tabs.Panel>
            </Tabs>
          )}
    </div>
  )
}
