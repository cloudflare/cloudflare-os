import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AdminGatekeeperInfo, AdminSettingsView, AdminWorkspaceDescription, AiChatMetadata } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { RefreshCwIcon } from '@/components/icons'
import { Button, LinkButton, ListGroup, MemberListItem, SettingRow, SettingsCard, Tabs, Tag, formatActivity, type TabsTab } from '@gadgets/ui'
import { useNow } from '@/hooks/useNow'
import type { AdminCapability } from '../AdminContext'
import { auditSettingsOf } from '../audit/auditSettings'
import { ContentAccess } from './ContentAccess'
import { accessName, chatMarks, connectionFacts, connectionTitle, grantGiver, liveGrant, vendorName, workspaceFigures, CHAT_MARK_NAMES, type ChatMark, type ViewFailure } from './directoryText'
import { Facts } from './Facts'
import { Figures } from './Figures'
import { InspectionHeader } from './InspectionHeader'
import type { InspectionReport, InspectTarget } from './inspectTarget'
import { ReasonedAction } from './ReasonedAction'
import { sharingStanding, type SharingStanding } from './sharingStanding'
import { useActivityPages } from './useActivityPages'
import { useInspection } from './useInspection'
import { useViewRead, type ViewRead } from './useViewRead'
import { ViewAnswer } from './ViewAnswer'
import { ViewEnded } from './ViewEnded'
import { WorkspaceActivity } from './WorkspaceActivity'
import { CHANGE_RECORDED, WorkspaceChanges } from './WorkspaceChanges'
import { WorkspaceContent } from './WorkspaceContent'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

// Opened for metadata, which is what a view is opened for unless content is asked for: nothing
// here reads a workspace's content.
const openWorkspace = (admin: AdminCapability, workspaceId: string, reason: string) => admin.inspectWorkspace(workspaceId, reason)

// Why a view of a workspace restarted from it no longer answers.
const RESTARTED: ViewFailure = { message: 'The workspace was restarted, which ended every session on it and this view with them.', refused: false, needsGrant: false, levelOff: false }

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

// A chat by its name and how it stands, with what an admin may do to it at its end: read it,
// while a grant lets admins, and stop its agent's turn, where the deployment lets admins.
const ChatRow = ({ chat, reading, onRead, stop }: { chat: AiChatMetadata; reading: boolean; onRead?: () => void; stop?: ReactNode }) => (
  <li data-chat={chat.id} className={cn(ROW, 'flex-row flex-wrap items-center justify-between gap-x-4')}>
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="truncate font-medium text-kumo-default">{chat.title || 'Untitled chat'}</span>
      <Facts>
        {chatMarks(chat).map((mark) => <Tag key={mark} className={MARK_LOOKS[mark]}>{CHAT_MARK_NAMES[mark]}</Tag>)}
        <time dateTime={chat.lastActive.toISOString()} title={chat.lastActive.toLocaleString()}>{formatActivity(chat.lastActive)}</time>
      </Facts>
    </div>
    {(onRead || stop) && (
      <div className="flex shrink-0 items-center gap-2">
        {stop}
        {onRead && <Button aria-pressed={reading} onClick={onRead}>{reading ? 'Reading' : 'Read'}</Button>}
      </div>
    )}
  </li>
)

// How someone the workspace is shared with stands with its connections, under their line: what
// refused them when they last tried to open it, or that an open of theirs passed.
const Standing = ({ standing }: { standing: SharingStanding }) => {
  if (standing.kind === 'unknown') return null
  // What was verified says an open of theirs was admitted, not that their latest was: one they
  // gave up on before anything was checked leaves no record either way.
  if (standing.kind === 'verified') return <p className="px-4 pb-3 text-sm text-kumo-subtle">Has got in before: an earlier open of theirs was admitted.</p>
  return (
    <div className="flex flex-col gap-1 px-4 pb-3 text-sm">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle">
        <Tag className="border-kumo-warning text-kumo-warning">Refused</Tag>
        <span className="wrap-anywhere">when they last tried to open {standing.opened}, <time dateTime={standing.at.toISOString()}>{TIME.format(standing.at)}</time></span>
      </p>
      <ul className="flex flex-col gap-0.5 text-kumo-default">
        {standing.connections.map(({ name, why }, index) => <li key={index} className="wrap-anywhere">{name}: {why}.</li>)}
      </ul>
    </div>
  )
}

// Why something more of the sharing could not be read, under what it leaves unsaid, with the way
// on that any read of a view has (`ViewAnswer`): the view opened again where it was refused, as
// one that has run out is, and the same read tried again otherwise.
const Unread = ({ what, read, onReopen }: { what: string; read: ViewRead<unknown>; onReopen: () => void }) => read.failure === undefined ? null : (
  <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-sm text-kumo-subtle">
    {what}: {read.failure.message}
    <Button variant="ghost" onClick={read.failure.refused ? onReopen : read.retry}>{read.failure.refused ? 'Open again' : 'Try again'}</Button>
  </p>
)

// Reads again what a tab shows, which is asked for: each read of a view is a record in the audit log.
const Refresh = ({ busy, onRefresh }: { busy: boolean; onRefresh: () => void }) => (
  <div className="flex justify-end px-3">
    <Button variant="ghost" icon={RefreshCwIcon} disabled={busy} onClick={onRefresh}>{busy ? 'Refreshing…' : 'Refresh'}</Button>
  </div>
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
  /** The feedback report it was opened from, whose grant lets its chats be read while it lasts. */
  report?: InspectionReport
  /** Between connections: nothing is opened or asked until the next is up, and what was read stays shown. */
  paused?: boolean
  /** The deployment turned out not to be at the level `settings` say, as when another admin lowered it since: they should be read again. */
  onSettingsStale?: () => void
  /** Reads `report` again, for its grant as it is now: one for all the reporter's workspaces is renewed without the workspace listing it. */
  onRefreshReport?: () => void
  /** Opens an account, by the name it is known by here. */
  onOpen: (target: InspectTarget, name?: string) => void
  targetHref?: (target: InspectTarget) => string
  onShowWorkspaceAudit?: (workspaceId: string) => void
  workspaceAuditHref?: (workspaceId: string) => string
}

/**
 * One workspace as an admin looks into it: how it is set up and how it stands. The view is held
 * for as long as this is shown, and each tab asks it only for what that tab shows, once, the
 * first time it is shown: every call on a view is a record in the audit log. What the
 * description says heads the page and is behind three of the tabs, so it is read as the view
 * opens. A view that ended says why in the tabs' place, with the way to open another.
 *
 * The view is opened for metadata, so nothing here reads what is in the workspace but a chat an
 * admin chooses to read while a grant lets them (`WorkspaceContent`, on a view of its own): a
 * grant the workspace lists, or the one given with the feedback report it was opened from
 * (`report`). Who it is shared with says how each of them stands with its connections
 * (`sharingStanding`): what refused them when they last tried to open it. Where the deployment
 * lets admins change a workspace, an agent's turn is stopped from its chat and the workspace
 * restarted from the summary (`WorkspaceChanges`), each for a reason. A restart ends the view,
 * which is said at once, with the way to open another. Whoever renders this keys it by the
 * workspace.
 */
export const WorkspaceInspection = ({ admin, workspaceId, reason, knownTitle, settings, report, paused, onSettingsStale, onRefreshReport, onOpen, targetHref, onShowWorkspaceAudit, workspaceAuditHref }: WorkspaceInspectionProps) => {
  const now = useNow()
  const { view, ended, shown, reopen, end } = useInspection(admin, openWorkspace, workspaceId, reason, paused)
  const [tab, setTab] = useState<Tab>('summary')
  // What came of asking to read its content, which outlasts the tab that asks.
  const [asked, setAsked] = useState<string>()
  const description = useViewRead(view, (opened) => opened.describe(), true)
  const diagnostics = useViewRead(view, (opened) => opened.getDiagnostics(), tab === 'summary')
  const chats = useViewRead(view, (opened) => opened.listChats(), tab === 'chats')
  // The connections name the ones a refusal counts, so the sharing tab reads them too.
  const connections = useViewRead(view, (opened) => opened.listGatekeepers(), tab === 'connections' || tab === 'sharing')
  const observers = useViewRead(view, (opened) => opened.listObservers(), tab === 'sharing')
  const activity = useActivityPages(view, tab === 'activity')
  // The chat being read, under a grant.
  const [reading, setReading] = useState<number>()

  const title = description.answer?.title ?? knownTitle
  const vendors = settings?.resourceVendors
  const grantOf = (workspace: AdminWorkspaceDescription) => liveGrant(workspace.grants, now)
  // A reporter may give admins all their workspaces, which no one workspace lists: the report
  // says so. A grant for this workspace alone is the workspace's to list, and the report's copy
  // of one is as it was when the report was read, so only what the workspace lists counts. The
  // report's copy of an account-wide one is gone by until a read under it is refused for want of
  // a grant, as one ended since is: from then on it is not one.
  const [reportGrantRefused, setReportGrantRefused] = useState(false)
  const reportGrant = !reportGrantRefused && report?.grant && report.grant.scope === 'account' && report.grant.endedAt === undefined && report.grant.expiresAt.getTime() > now
    ? report.grant
    : undefined
  // Whether the deployment lets admins read content at all, below which a grant on record lets
  // nobody. Undefined until the settings are read, and not so on a backend that says nothing of it.
  const contentLevel = settings && auditSettingsOf(settings)?.adminWorkspaceAccess.effective === 'content'
  const off = contentLevel === false
  // The grant the workspace lists, which is enough to read under by itself, and whether a chat
  // can be read at all: under it or the report's, once the deployment is known to be at Content.
  const listed = description.answer && grantOf(description.answer)
  const readable = (listed ?? reportGrant) !== undefined && contentLevel === true
  // A chat being read is put away as that ends, as when the last grant runs out while it is open.
  if (!readable && reading !== undefined) setReading(undefined)
  // The chat its reader's Close last put away, whose line's Read takes focus back: the reader,
  // which had it, is gone.
  const chatLines = useRef<HTMLUListElement>(null)
  const closed = useRef<number>(undefined)
  useEffect(() => {
    if (reading !== undefined || closed.current === undefined) return
    chatLines.current?.querySelector<HTMLElement>(`[data-chat="${closed.current}"] button:last-of-type`)?.focus()
    closed.current = undefined
  }, [reading])

  return (
    <div ref={shown} className="contents">
      <InspectionHeader title={title === undefined ? 'Workspace' : title || 'Untitled workspace'} id={workspaceId} reason={reason} />
      {ended
        ? (
            <>
              <ViewEnded of="workspace" failure={ended} onReopen={reopen} />
              {/* A change takes the workspace's id and a reason, and no view: how far admins may look does not bound it. */}
              {settings?.adminWorkspaceWrites === true && (
                <WorkspaceChanges admin={admin} workspaceId={workspaceId} title={title ?? ''} reason={reason} enabled />
              )}
            </>
          )
        : (
            // In from the edge by what brings the tabs' words to where the titles under them start.
            <Tabs value={tab} onValueChange={setTab} tabs={TABS} aria-label="Workspace" align="start" className="gap-6 px-1">
              <Tabs.Panel value="summary" className="-mx-1 flex flex-col gap-8">
                <ViewAnswer read={description} what="the workspace" onReopen={reopen}>
                  {(workspace) => {
                    const grant = grantOf(workspace)
                    // The one the admins approved is theirs to end. One from the workspace's side
                    // is its owner's, and goes on letting admins read once theirs has ended, as the
                    // one given with the report it was opened from does: whichever lasts longer.
                    const approved = liveGrant(workspace.grants, now, 'admins')
                    const outlasting = grant && approved && grant.id !== approved.id ? grant : undefined
                    const remains = [liveGrant(workspace.grants, now, 'owner')?.expiresAt, reportGrant?.expiresAt]
                      .reduce<Date | undefined>((latest, until) => (until && (!latest || until > latest) ? until : latest), undefined)
                    return (
                      <SettingsCard>
                        <SettingRow title="Owner" description={<span className="font-mono break-all">{workspace.owner.id}</span>}>
                          <LinkButton href={targetHref?.({ user: workspace.owner.id })} onClick={() => onOpen({ user: workspace.owner.id }, workspace.owner.name)} className={cn(NAMED, 'wrap-anywhere')}>
                            {workspace.owner.name || workspace.owner.id}
                          </LinkButton>
                        </SettingRow>
                        <SettingRow
                          title="What admins can see"
                          description={grant
                            ? contentLevel === true
                              ? `${grantGiver(grant)}. Its chats can be read from the Chats tab, and each read is recorded.${outlasting && approved ? ` Admins also approved a grant of their own, until ${TIME.format(approved.expiresAt)}.` : ''}`
                              // A grant the workspace still lists lets nobody read while the level is lower.
                              : `${grantGiver(grant)}, until ${TIME.format(grant.expiresAt)}${off ? ', but reading a workspace’s content is turned off on this deployment' : ''}.`
                            : reportGrant
                              ? `Its owner gave admins access with the feedback report this was opened from${contentLevel === true
                                ? '. Its chats can be read from the Chats tab, and each read is recorded'
                                : `, until ${TIME.format(reportGrant.expiresAt)}${off ? ', but reading a workspace’s content is turned off on this deployment' : ''}`}.`
                              : 'How it is set up, and none of what is in it.'}
                        >
                          <Tag>{(grant ?? reportGrant) && contentLevel === true ? `Content until ${TIME.format((grant ?? reportGrant)!.expiresAt)}` : 'Metadata'}</Tag>
                          {approved && (
                            <ReasonedAction
                              // Said as ending theirs, never as stopping every read: another grant may go on.
                              label="End admins’ grant"
                              title={`End the grant admins approved for ${workspace.title || 'this workspace'}?`}
                              // Another grant goes on letting admins read only where the deployment lets them at all.
                              description={`The grant the admins approved ends now, for every admin.${remains && contentLevel === true ? ` Admins can still read its content until ${TIME.format(remains)}, under the one from the workspace’s side.` : ''} It is recorded in the audit log with your reason.`}
                              initialReason={reason}
                              confirmLabel="End grant"
                              pendingLabel="Ending…"
                              onConfirm={async (why) => {
                                await admin.endWorkspaceGrant(workspaceId, approved.id, why)
                                setReading(undefined)
                                // What came of asking for it is done with: it can be asked for again.
                                setAsked(undefined)
                                description.retry()
                              }}
                            />
                          )}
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
                {description.answer && typeof settings?.adminWorkspaceWrites === 'boolean' && (
                  <WorkspaceChanges
                    admin={admin}
                    workspaceId={workspaceId}
                    title={description.answer.title}
                    reason={reason}
                    enabled={settings.adminWorkspaceWrites}
                    // The restart ends this view with every session on the workspace, a moment
                    // after it is answered and with nothing to say so: a read on it then only
                    // fails. It is said to have ended at once, with the way to open another.
                    onRestarted={() => end(RESTARTED)}
                  />
                )}
              </Tabs.Panel>
              <Tabs.Panel value="chats" className="-mx-1 flex flex-col gap-3">
                {chats.answer && (
                  // A turn that started or ended since the chats were listed shows once they are
                  // listed again. The description too, for a grant given since, as by a request
                  // another admin approved, and the report's grant is gone by again: a read under
                  // it can be refused while the owner's account could not be asked, which passes.
                  // The settings too: a grant still live lets a chat be read again once another
                  // admin puts how far admins may look back to Content.
                  <Refresh
                    busy={chats.busy || description.busy}
                    onRefresh={() => {
                      chats.retry()
                      description.retry()
                      setReportGrantRefused(false)
                      onRefreshReport?.()
                      onSettingsStale?.()
                    }}
                  />
                )}
                <ViewAnswer read={chats} what="the chats" onReopen={reopen}>
                  {(listed) => listed.length === 0
                    ? <p className="px-5 text-base text-kumo-subtle">This workspace has no chats.</p>
                    : (
                        <ListGroup label="Chats">
                          <ul ref={chatLines} className="flex flex-col">
                            {listed.map((chat) => (
                              <ChatRow
                                key={chat.id}
                                chat={chat}
                                reading={reading === chat.id}
                                onRead={readable ? () => setReading((current) => (current === chat.id ? undefined : chat.id)) : undefined}
                                // A turn waiting on a decision is stopped too: stopped, it does not go on once the decision is made.
                                stop={(chat.activeAgent || chat.awaitingDecision) && settings?.adminWorkspaceWrites === true && (
                                  <ReasonedAction
                                    label="Stop agent"
                                    title={`Stop the agent in ${chat.title || 'this chat'}?`}
                                    description={`Its turn ends where it is, as when someone in the chat stops it. ${CHANGE_RECORDED}`}
                                    initialReason={reason}
                                    confirmLabel="Stop agent"
                                    pendingLabel="Stopping…"
                                    onConfirm={async (why) => {
                                      await admin.writeWorkspace(workspaceId, 'stopAgent', { chatId: chat.id }, why)
                                      chats.retry()
                                    }}
                                  />
                                )}
                              />
                            ))}
                          </ul>
                        </ListGroup>
                      )}
                </ViewAnswer>
                {readable && reading !== undefined && chats.answer?.some(({ id }) => id === reading) && (
                  <WorkspaceContent
                    admin={admin}
                    workspaceId={workspaceId}
                    reason={reason}
                    chat={{ id: reading, title: chats.answer.find(({ id }) => id === reading)!.title }}
                    // Under a grant the workspace lists where it lists one, which needs no report
                    // to still be there. For the report only where its account-wide grant is all
                    // there is, which the workspace cannot list.
                    forReport={report && !listed && reportGrant ? report.id : undefined}
                    paused={paused}
                    // The grant gone by has ended since it was read: the report's is no longer
                    // one, and what the workspace lists is read again.
                    onGrantRequired={() => (listed ? description.retry() : setReportGrantRefused(true))}
                    // Content has been turned off since the settings were read: the chat is put
                    // away, and the settings read again, which is what stops chats being offered.
                    onLevelOff={() => {
                      setReading(undefined)
                      onSettingsStale?.()
                    }}
                    onClose={() => {
                      closed.current = reading
                      setReading(undefined)
                    }}
                  />
                )}
                {description.answer && (
                  <ContentAccess
                    admin={admin}
                    workspaceId={workspaceId}
                    title={description.answer.title}
                    reason={reason}
                    grant={grantOf(description.answer)}
                    reportGrantUntil={reportGrant?.expiresAt}
                    contentLevel={contentLevel}
                    superAdmin={typeof settings?.superAdmin === 'boolean' ? settings.superAdmin : undefined}
                    asked={asked}
                    onAsked={setAsked}
                    // Read again for the grant it gave, which is what lets a chat be read.
                    onApproved={description.retry}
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
                {description.answer && observers.answer && (
                  // How someone stands changes as they try again, which shows once it is read again.
                  <Refresh
                    busy={description.busy || observers.busy || connections.busy}
                    onRefresh={() => {
                      description.retry()
                      observers.retry()
                      connections.retry()
                    }}
                  />
                )}
                <ViewAnswer read={description} what="who it is shared with" onReopen={reopen}>
                  {(workspace) => (
                    <>
                      <ListGroup label="People with access">
                        <MemberListItem name={workspace.owner.name || workspace.owner.id} role="Owner" detail={workspace.owner.name ? workspace.owner.id : undefined} />
                        {workspace.collaborators.map(({ profile, access }) => (
                          <Fragment key={profile.id}>
                            <MemberListItem name={profile.name || profile.id} role={accessName(access)} detail={profile.name ? profile.id : undefined} />
                            {observers.answer && (
                              <Standing standing={sharingStanding(profile.id, observers.answer, workspace.workpieces, connections.answer, (vendorId) => vendorName(vendors, vendorId))} />
                            )}
                          </Fragment>
                        ))}
                      </ListGroup>
                      <Unread what="Couldn’t read how each of them stands with its connections" read={observers} onReopen={reopen} />
                      {/* What names the connections a refusal counts, which are told by their ids until it is read. */}
                      {observers.answer && <Unread what="Couldn’t read what its connections are called" read={connections} onReopen={reopen} />}
                      <p className="px-5 text-sm text-kumo-subtle">
                        {workspace.ownerInvitesOnly ? 'Only its owner can invite people to it.' : 'Its owner and anyone who can edit it can invite people to it.'}
                        {' '}A refusal is what a connection found when that person last tried, which may have changed since.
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
