import { useState } from 'react'
import { Folder02Icon, PlusSignIcon, TickDouble02Icon } from '@/components/icons'
import type { WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { Button, EmptyState, HeaderBubble, ListToolbar, NoMatches, PageLayout, formatActivity, useListView, useNarrowScreen } from '@gadgets/ui'
import { RemoveWorkspaceDialog } from '@/blocks/RemoveWorkspaceDialog'
import { WorkspaceCard } from '@/blocks/WorkspaceCard'
import { WorkspaceRow } from '@/blocks/WorkspaceRow'
import { workspacePinSource } from '@/blocks/pinDrag'
import { CardGrid } from '@/components/CardGrid'
import { GroupedList } from '@/components/GroupedList'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { resultKeys } from '@/hooks/resultKeys'
import { useUnread } from '@/notifications/UnreadContext'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { ShareWorkspaceDialog } from './ShareWorkspaceDialog'
import { shareStanding } from './sharingRules'
import { isWorkspaceMuted } from './workspaceMute'
import { useRenameWorkspace, useSetWorkspaceMuted, useSetWorkspacePinned, useWorkspaces } from './WorkspacesContext'
import { workspacePinKey } from '@/prefs/pinKeys'
import { leavePinOrder } from './pinOrder'
import { keepStarredOrder, orderStarred, setWorkspaceStarred } from './starredOrder'
import { useWorkspaceLooks } from './useWorkspaceLooks'
import { workspaceLabel } from './workspaceLabel'
import { useWorkspaceRemoval } from './useWorkspaceRemoval'
import { removalOf } from './workspaceRemoval'
import { useFeedbackReportsShown, useReportFeedback } from '@/feedbackReports/FeedbackReportsContext'
import { reportAccessOf } from '@/feedbackReports/reportContext'
import { chatsPaused, joinedWorkspaces, workspaceList, workspaceTitle } from './workspaceList'

export type WorkspacesPaneProps = {
  onOpenWorkspace: (id: string) => void
  /** A workspace's address, for its row to link to so that it can be opened in another tab. */
  workspaceHref?: (id: string) => string
  /** Starts a chat in a new workspace. */
  onNewWorkspace: () => void
  /** Starts a chat in a workspace, from its more menu. */
  onNewChat?: (id: string) => void
  /** Goes to a workspace's settings, from its more menu. */
  onOpenSettings?: (id: string) => void
}

/**
 * All the user's workspaces: the starred ones first, in the order the user put them in (the latest
 * starred first until then), then the rest in the order chosen (most recently active first, until
 * another is), grouped as that order groups them, each marked while it has anything unread, while
 * its chats are not kept up to date for the viewer (`chatsPaused`), and while it is pinned to the
 * sidebar, which is apart from its star, with its more menu where it is right-clicked. Over
 * them, the list's controls: a search, rows or cards, the order, filters (unread among them), the
 * way to mark everything read while anything is unread, and the way to start a new one.
 */
export const WorkspacesPane = ({ onOpenWorkspace, workspaceHref, onNewWorkspace, onNewChat, onOpenSettings }: WorkspacesPaneProps) => {
  const workspaces = useWorkspaces()
  const setPinned = useSetWorkspacePinned()
  const rename = useRenameWorkspace()
  const setMuted = useSetWorkspaceMuted()
  const { user } = useApi()
  // The workspace people are being invited to, from its more menu.
  const [inviting, setInviting] = useState<{ id: string; title: string; open: boolean }>()
  const preferences = usePreferences()
  const { workspaceStars } = usePreferencesSnapshot()
  const looks = useWorkspaceLooks()
  const connection = useConnectionNotice()
  // Why the last pin or unpin did not hold, or what was not marked read.
  const [problem, setProblem] = useState<string>()
  useDocumentTitle('Workspaces')

  // Those the user is in: an app shared with them alone is in their Library.
  const all = workspaces.status === 'ready' ? joinedWorkspaces(workspaces.workspaces) : []
  const removing = useWorkspaceRemoval()
  const unread = useUnread()
  const unreadIds = new Set(unread?.totals.workspaces.keys())
  const starredIds = new Set(workspaceStars)
  const list = useListView('workspaces', workspaceList(unreadIds, starredIds))
  const shown = list.narrow(all)
  const starred = orderStarred(shown.filter(({ id }) => starredIds.has(id)), workspaceStars)
  const timeOf = (workspace: WorkspaceMetadataWithTimestamps) => formatActivity(list.order.at(workspace))
  const groups = [
    ...(starred.length > 0 ? [{ key: 'starred', label: 'Starred', entries: starred.map((workspace) => ({ value: workspace, time: timeOf(workspace) })) }] : []),
    ...list.arrange(shown.filter(({ id }) => !starredIds.has(id))).map(({ key, label, entries }) => ({
      key: `${list.order.id}:${key}`,
      label,
      entries: entries.map(({ value, time }) => ({ value, time: time ?? timeOf(value) })),
    })),
  ]

  const star = (id: string, on: boolean) => {
    if (!connection?.blocked()) setWorkspaceStarred(preferences, id, on)
  }

  // To the sidebar, where it comes first, as the latest pinned does.
  const pin = (id: string, on: boolean) => {
    setProblem(undefined)
    if (connection?.blocked()) return
    leavePinOrder(preferences, workspacePinKey(id))
    setPinned(id, on).catch((error: unknown) => {
      setProblem(`Couldn’t ${on ? 'pin' : 'unpin'} the workspace: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  // What a more menu asked for, shown at once by the list and said here if it was refused.
  const attempt = (what: string, act: () => Promise<void>) => {
    setProblem(undefined)
    if (connection?.blocked()) return
    act().catch((error: unknown) => {
      setProblem(`Couldn’t ${what}: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  // The marks clear as the account says they have.
  const markRead = (what: string, mark: () => Promise<void>) => attempt(`mark ${what} read`, mark)

  // Only with all of the starred there: putting some of them in order would lose the others' places.
  const reorderStarred = list.narrowed ? undefined : (order: string[]) => {
    if (!connection?.blocked()) keepStarredOrder(preferences, order)
  }
  const reportFeedback = useReportFeedback()
  const feedbackShown = useFeedbackReportsShown()
  // What a row and a card are both given.
  const propsOf = (workspace: WorkspaceMetadataWithTimestamps) => ({
    workspaceLabel: workspaceLabel(workspace.title),
    workspaceLook: looks[workspace.id],
    title: workspaceTitle(workspace),
    starred: starredIds.has(workspace.id),
    onStarredChange: (on: boolean) => star(workspace.id, on),
    sidebar: { pinned: workspace.pinned === true, onPinnedChange: (on: boolean) => pin(workspace.id, on) },
    more: {
      onNewChat: onNewChat && (() => onNewChat(workspace.id)),
      onRename: (title: string) => attempt('rename the workspace', () => rename(workspace.id, title)),
      // Whoever may let people in, from where it is: its address.
      onInvite: workspaceHref && shareStanding(workspace, user).canShare ? () => setInviting({ id: workspace.id, title: workspaceTitle(workspace), open: true }) : undefined,
      onOpenSettings: onOpenSettings && (() => onOpenSettings(workspace.id)),
      mute: {
        muted: isWorkspaceMuted(workspace),
        // On or off from here: one muted here stays so until it is turned back on.
        onMutedChange: (muted: boolean) => attempt(muted ? 'mute the workspace' : 'unmute the workspace', () => setMuted(workspace.id, muted ? 'indefinite' : false)),
      },
      onReportFeedback: feedbackShown
        ? () => reportFeedback({ workspace: { id: workspace.id, access: reportAccessOf(workspace), title: workspaceTitle(workspace) } })
        : undefined,
    },
    href: workspaceHref?.(workspace.id),
    unread: unread && unreadIds.has(workspace.id) ? { onMarkRead: () => markRead('the workspace', () => unread.markWorkspaceRead(workspace.id)) } : undefined,
    chatsPaused: chatsPaused(workspace),
    removal: {
      kind: removalOf(workspace),
      onSelect: () => removing.ask({ id: workspace.id, title: workspace.title, removal: removalOf(workspace) }),
    },
    onSelect: () => onOpenWorkspace(workspace.id),
    pin: workspacePinSource({ id: workspace.id, label: workspaceLabel(workspace.title), look: looks[workspace.id] }),
  })

  // Under the list on a narrow screen, in reach of a thumb, and over it otherwise.
  const narrow = useNarrowScreen()
  const toolbar = (
    <ListToolbar
      noun="workspaces"
      {...list.controls}
      at={narrow ? 'bottom' : 'top'}
      // Searched as soon as the page is there, but on a narrow screen, where that would bring up the keyboard.
      searchAutoFocus={!narrow}
      action={(
        <span className="flex gap-2">
          {/* While anything is unread, which the Unread filter narrows to. */}
          {unread && unread.totals.total > 0 && (
            <Button icon={TickDouble02Icon} aria-label="Mark all read" title="Mark all read" onClick={() => markRead('everything', unread.markAllRead)} />
          )}
          <Button variant="primary" onClick={onNewWorkspace}>New</Button>
        </span>
      )}
    />
  )

  // With none yet there is nothing to look through: no controls, and the empty state in the middle.
  const nothing = workspaces.status === 'ready' && all.length === 0

  return (
    <PageLayout
      fill={nothing}
      footer={narrow && !nothing ? toolbar : undefined}
      header={(
        <HeaderBubble>
          <h1 className="flex h-(--control-size) items-center gap-2 rounded-full bg-kumo-base pr-(--control-pad) pl-(--control-pad-icon) text-(length:--control-text) font-medium text-kumo-default ring-1 ring-kumo-line [&>svg]:size-[1.125em]">
            <Folder02Icon aria-hidden="true" />
            Workspaces
          </h1>
        </HeaderBubble>
      )}
    >
      <div onKeyDown={resultKeys} className={cn('mx-auto flex w-full max-w-3xl flex-col gap-4 pt-2 pb-8', nothing && 'flex-1')}>
        {!narrow && !nothing && toolbar}
        {workspaces.status === 'loading' && <p role="status" className="appears-late px-4 text-base text-kumo-subtle">Loading workspaces…</p>}
        {workspaces.status === 'failed' && <p className="px-4 text-base text-kumo-subtle">Couldn’t load workspaces: {workspaces.message}</p>}
        {workspaces.status === 'ready' && all.length === 0 && (
          <EmptyState
            icon={Folder02Icon}
            title="No workspaces yet"
            description="A workspace keeps chats together with everything they make, for you and whoever you invite. Each chat you start makes one."
            actions={[{ label: 'New workspace', icon: PlusSignIcon, variant: 'primary', onClick: onNewWorkspace }]}
          />
        )}
        {all.length > 0 && shown.length === 0 && <NoMatches noun="workspaces" onShowAll={list.showAll} />}
        {problem && <p role="alert" className="px-4 text-base text-kumo-subtle">{problem}</p>}
        {shown.length > 0 && (
          // Another order or view is another list, cut to rather than moved to row by row.
          <div key={`${list.mode}:${list.order.id}`}>
            {list.mode === 'list'
              ? (
                  <GroupedList
                    groups={groups.map(({ key, label, entries }) => ({
                      key,
                      label,
                      rows: entries.map(({ value, time }) => ({ key: value.id, content: <WorkspaceRow {...propsOf(value)} time={time} /> })),
                      onReorder: key === 'starred' ? reorderStarred : undefined,
                    }))}
                  />
                )
              : (
                  <CardGrid
                    groups={groups.map(({ key, label, entries }) => ({
                      key,
                      label,
                      cards: entries.map(({ value, time }) => ({ key: value.id, content: <WorkspaceCard {...propsOf(value)} time={time} /> })),
                      onReorder: key === 'starred' ? reorderStarred : undefined,
                    }))}
                  />
                )}
          </div>
        )}
      </div>
      {removing.dialog && <RemoveWorkspaceDialog {...removing.dialog} />}
      {inviting && workspaceHref && (
        <ShareWorkspaceDialog
          key={inviting.id}
          workspaceId={inviting.id}
          title={inviting.title}
          page={new URL(workspaceHref(inviting.id), window.location.href).href}
          open={inviting.open}
          onOpenChange={(open) => setInviting((current) => current && { ...current, open })}
        />
      )}
    </PageLayout>
  )
}
