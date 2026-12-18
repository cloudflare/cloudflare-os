import { useEffect, useState } from 'react'
import { Folder02Icon, PlusSignIcon, TickDouble02Icon } from '@/components/icons'
import type { WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import { Button, EmptyState, HeaderBubble, ListToolbar, NoMatches, PageLayout, SearchField, Tabs, formatActivity, useListView, useNarrowScreen } from '@gadgets/ui'
import { RemoveWorkspaceDialog } from '@/blocks/RemoveWorkspaceDialog'
import { WorkspaceCard } from '@/blocks/WorkspaceCard'
import { WorkspaceRow } from '@/blocks/WorkspaceRow'
import { workspacePinSource } from '@/blocks/pinDrag'
import { CardGrid } from '@/components/CardGrid'
import { GroupedList } from '@/components/GroupedList'
import { ViewModeToggle } from '@/components/ViewModeToggle'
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
import { setWorkspaceStarred } from './starredOrder'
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
}

/**
 * All the user's workspaces, in the order chosen (most recently active first, until another is),
 * grouped as that order groups them, each marked while it has anything unread, while its chats are
 * not kept up to date for the viewer (`chatsPaused`), while it is starred (which puts it on the
 * start page, and which the Starred filter narrows to), and while it is pinned to the sidebar,
 * which is apart from its star, with its more menu where it is right-clicked. Over them, the
 * list's controls: a search, rows or cards, the order, filters (starred and unread among them),
 * the way to mark everything read while anything is unread, and the way to start a new one.
 */
export const WorkspacesPane = ({ onOpenWorkspace, workspaceHref, onNewWorkspace, onNewChat }: WorkspacesPaneProps) => {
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
  const list = useListView('workspaces', workspaceList(unreadIds))
  const shown = list.narrow(all)
  const timeOf = (workspace: WorkspaceMetadataWithTimestamps) => formatActivity(list.order.at(workspace))
  const groups = list.arrange(shown).map(({ key, label, entries }) => ({
    key: `${list.order.id}:${key}`,
    label,
    entries: entries.map(({ value, time }) => ({ value, time: time ?? timeOf(value) })),
  }))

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

  const ALL_TAB = 'all'
  const workspaceTabs = [
    { value: ALL_TAB, label: 'All' },
    { value: 'unread', label: 'Unread' },
    { value: 'mine', label: 'Mine' },
    { value: 'shared', label: 'Shared with me' },
  ]
  const activeTab = workspaceTabs.some(({ value }) => value === list.controls.filter.value[0])
    ? list.controls.filter.value[0]
    : ALL_TAB

  const actions = (
    <span className="flex shrink-0 items-center gap-2">
      {/* While anything is unread, which the Unread filter narrows to. */}
      {unread && unread.totals.total > 0 && (
        <Button icon={TickDouble02Icon} aria-label="Mark all read" title="Mark all read" onClick={() => markRead('everything', unread.markAllRead)} />
      )}
      <Button variant="primary" icon={PlusSignIcon} onClick={onNewWorkspace}>New</Button>
    </span>
  )

  // Under the list on a narrow screen, in reach of a thumb; on desktop, Row 1 has the prominent
  // search bar, grid/list view toggle, and New button, while Row 2 pairs the filter tabs with the Sort pill.
  const narrow = useNarrowScreen()
  const filterCount = list.controls.filter.value.length
  const setFilter = list.controls.filter.onChange
  // Desktop shows single-select tabs rather than the multi-facet filter menu; drop any secondary
  // narrow-screen filter when widening so no hidden filter stays applied.
  useEffect(() => {
    if (!narrow && filterCount > 1) setFilter(activeTab === ALL_TAB ? [] : [activeTab])
  }, [narrow, filterCount, activeTab, setFilter])
  const viewToggle = <ViewModeToggle value={list.controls.view.value} onChange={list.controls.view.onChange} />
  const toolbar = narrow
    ? (
        <ListToolbar
          noun="workspaces"
          {...list.controls}
          at="bottom"
          action={actions}
        />
      )
    : (
        <ListToolbar
          noun="workspaces"
          order={list.controls.order}
          at="top"
          inline
          labeled
        />
      )

  // With none yet there is nothing to look through: no controls, and the empty state in the middle.
  const nothing = workspaces.status === 'ready' && all.length === 0
  const dateGrouped = list.order.id === 'active' || list.order.id === 'created'

  const listBody = (
    <>
      {workspaces.status === 'loading' && <p role="status" className="appears-late px-4 text-base text-kumo-subtle">Loading workspaces…</p>}
      {workspaces.status === 'failed' && <p className="px-4 text-base text-kumo-subtle">Couldn’t load workspaces: {workspaces.message}</p>}
      {all.length > 0 && shown.length === 0 && <NoMatches noun="workspaces" onShowAll={list.showAll} />}
      {problem && <p role="alert" className="px-4 text-base text-kumo-subtle">{problem}</p>}
      {shown.length > 0 && (
        // Another tab, order or view is another list, cut to rather than moved to row by row.
        <div key={`${activeTab}:${list.mode}:${list.order.id}`}>
          {list.mode === 'list'
            ? (
                <GroupedList
                  groups={groups.map(({ key, label, entries }) => ({
                    key,
                    label,
                    rows: entries.map(({ value, time }) => ({ key: value.id, content: <WorkspaceRow {...propsOf(value)} time={time} /> })),
                  }))}
                />
              )
            : (
                <CardGrid
                  tiles
                  groups={groups.map(({ key, label, entries }) => ({
                    key,
                    label,
                    labelHidden: dateGrouped,
                    cards: entries.map(({ value, time }) => ({ key: value.id, content: <WorkspaceCard {...propsOf(value)} time={time} /> })),
                  }))}
                />
              )}
        </div>
      )}
    </>
  )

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
      {nothing ? (
        <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 pt-2 pb-8">
          <EmptyState
            icon={Folder02Icon}
            title="No workspaces yet"
            description="A workspace keeps chats together with everything they make, for you and whoever you invite. Each chat you start makes one."
            actions={[{ label: 'New workspace', icon: PlusSignIcon, variant: 'primary', onClick: onNewWorkspace }]}
          />
        </div>
      ) : narrow ? (
        <div onKeyDown={resultKeys} className="mx-auto flex w-full max-w-3xl flex-col gap-4 pt-2 pb-8">
          {listBody}
        </div>
      ) : (
        <div onKeyDown={resultKeys} className="mx-auto flex w-full max-w-3xl flex-col gap-2.5 pt-2 pb-8">
          <div className="flex items-center gap-2">
            <SearchField
              value={list.controls.search.value}
              onValueChange={list.controls.search.onChange}
              label="Search workspaces"
              expanded
              autoFocus
              className="flex-1"
            />
            {viewToggle}
            {actions}
          </div>
          <Tabs
            value={activeTab}
            onValueChange={(next) => list.controls.filter.onChange(next === ALL_TAB ? [] : [next])}
            tabs={workspaceTabs}
            aria-label="Workspaces"
            scrolls
            align="start"
            end={toolbar}
            className="gap-4"
          >
            <Tabs.Panel value={activeTab} className="flex flex-col gap-4">
              {listBody}
            </Tabs.Panel>
          </Tabs>
        </div>
      )}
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
