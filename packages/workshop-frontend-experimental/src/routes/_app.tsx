import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createFileRoute, Outlet, useLocation, useMatch, useNavigate, useParams, useRouter } from '@tanstack/react-router'
import { isUrlId } from '@gadgets/workshop-shared/api'
import { asideItemFor, carriedOpen, formatAsideRef, itemPage as itemPageTo, itemPageId, keptVersion, outputPage, pageOf, parseAsideRef, parseItemPageId, type AsideItem, type AsideOutput } from '@/aside/asideItems'
import { GadgetLinkPane } from '@/aside/GadgetLinkPane'
import { asideItemIcon } from '@/aside/asideItemIcon'
import { AsidePane } from '@/aside/AsidePane'
import { rememberShown } from '@/aside/lastShown'
import { carryAside, useAsideNavigation, useSpotAddress, type BesideRef } from '@/aside/useAsideNavigation'
import { ChatLibraryContext, chatLibraryKey } from '@/aside/ChatLibraryContext'
import { useChatLibrary } from '@/aside/useChatLibrary'
import { waitingCountsOf, waitingWords } from '@/workspaces/waitingWords'
import { ConnectionIsland, type ConnectionIslandState } from '@/blocks/ConnectionIsland'
import { SettingsSidebar } from '@/blocks/SettingsSidebar'
import type { PinnedApp } from '@/blocks/PinnedWorkspaces'
import { PinDragProvider } from '@/blocks/pinDrag'
import { AgentsActivityPill } from '@/blocks/AgentsActivityPill'
import { Sidebar, type SidebarActions, type SidebarChat, type SidebarPin, type SidebarWorkspace, type WorkspaceFolder } from '@/blocks/Sidebar'
import { useAgentsProto } from '@/hooks/useAgentsProto'
import { useSimulatedAgentRuns } from '@/hooks/useSimulatedAgentRuns'
import { useMultiWorkspaceChats } from '@/workspaces/useMultiWorkspaceChats'
import { ChatSessionsProvider } from '@/chat/ChatSessionsProvider'
import { gadgetAsks, totalGadgetAsks } from '@/workspaces/WorkspaceSummaries'
import { useGadgetsIa } from '@/hooks/useGadgetsIa'
import { useWorkspaceSummaries } from '@/workspaces/WorkspaceSummariesContext'
import { WorkspaceSummariesProvider } from '@/workspaces/WorkspaceSummariesProvider'
import { OutputsFeedProvider } from '@/library/OutputsFeedProvider'
import { useLibrarySnapshot } from '@/library/OutputsFeedContext'
import { outputTitle } from '@/library/libraryList'
import { setAppPinned } from '@/library/pinnedApps'
import { useGadgetLooks } from '@/library/useGadgetLooks'
import { appOfPinKey, appPinKey, workspacePinKey } from '@/prefs/pinKeys'
import { keepPinOrder, withPinAt } from '@/workspaces/pinOrder'
import { formatActivity, useNarrowScreen } from '@gadgets/ui'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { UserPreferencesProvider } from '@/rpc/UserPreferencesProvider'
import { AppShell } from '@/layouts/AppShell'
import { NarrowShell } from '@/layouts/NarrowShell'
import { useUnread } from '@/notifications/UnreadContext'
import { UnreadProvider } from '@/notifications/UnreadProvider'
import { useBrowserPushSync } from '@/notifications/useBrowserPush'
import { useTaskNotices } from '@/notifications/useTaskNotices'
import { readLayoutPrefs, writeLayoutPrefs } from '@/prefs/layoutPrefs'
import { useApi } from '@/rpc/ApiContext'
import { signOut } from '@/rpc/signOut'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { FeatureFlagsProvider } from '@/rpc/FeatureFlagsProvider'
import { RpcGate } from '@/rpc/RpcGate'
import { hasNextUiCookie, switchToClassicUi, useClassicUiFallback } from '@/rpc/useClassicUiFallback'
import { unsentWork } from '@/hooks/unsentWork'
import { SwitchDesignDialog } from '@/blocks/SwitchDesignDialog'
import { useServerConfig } from '@/rpc/serverConfig'
import { sharedConnection } from '@/rpc/sharedConnection'
import { useIsAdmin } from '@/settings/admin/useIsAdmin'
import { SiteFrame } from '@/rpc/SiteFrame'
import { siteLogoUrl } from '@/rpc/siteLook'
import { BillingAccountPrompt } from '@/settings/BillingAccountPrompt'
import { OnboardingGate } from '@/settings/OnboardingGate'
import { appNavId, appOfNavId, FIRST_SECTION, isSettingsSection, settingsNavGroups } from '@/settings/settingsSections'
import { useOwnAvatar } from '@/settings/useOwnAvatar'
import { ShareLinkGate } from '@/workspaces/ShareLinkGate'
import { useSetWorkspaceMuted, useSetWorkspacePinned, useWorkspaces } from '@/workspaces/WorkspacesContext'
import { WorkspacesProvider } from '@/workspaces/WorkspacesProvider'
import { recentChatKey } from '@/workspaces/recentChats'
import { orderStarred } from '@/workspaces/starredOrder'
import { useRecentChats } from '@/workspaces/useRecentChats'
import { useGhostChats, type GhostChat } from '@/workspaces/useGhostChats'
import { isWorkspaceMuted } from '@/workspaces/workspaceMute'
import { RecentChatsProvider } from '@/workspaces/RecentChatsProvider'
import { useLiveWorkspace } from '@/workspaces/useLiveWorkspace'
import { useRecordVisit } from '@/workspaces/useFrequentVisits'
import { useWorkspaceAddress } from '@/workspaces/useWorkspaceAddress'
import { WorkspaceUrlIdPage } from '@/workspaces/WorkspaceUrlIdPage'
import { useWorkspaceLooks } from '@/workspaces/useWorkspaceLooks'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { chatTitle } from '@/workspaces/chatList'
import { chatsPaused, joinedWorkspaces, workspaceTitle } from '@/workspaces/workspaceList'
import { ObserverAccessProvider, usePageAccessQuestion } from '@/connections/ObserverAccessProvider'
import { sidebarConnections } from '@/connections/sidebarConnections'
import { useExpiredAccounts } from '@/connections/useExpiredAccounts'
import { useConnections } from '@/connections/useConnections'
import { GatekeeperAppsProvider } from '@/gatekeeperApps/GatekeeperAppsProvider'
import { useFeedbackReportCount, useFeedbackReportsShown, useReportFeedback } from '@/feedbackReports/FeedbackReportsContext'
import { FeedbackReportsProvider } from '@/feedbackReports/FeedbackReportsProvider'
import { reportAccessOf } from '@/feedbackReports/reportContext'
import { useGatekeeperApps } from '@/gatekeeperApps/GatekeeperAppsContext'
import { AppSearch, type SearchContext } from './-AppSearch'
import { atSettingsStart, settingsExitSteps } from './-settingsSteps'

// The address's hash while what is shown fills the window.
const FULL_SCREEN = 'fullscreen'

/** Everything under here needs the backend; routes outside it (the gallery) work without one. */
export const Route = createFileRoute('/_app')({
  component: () => (
    <SiteFrame>
      <RpcGate connection={sharedConnection()}>
        {/* Outermost, so that whatever opens a workspace asks the user to confirm their access where it must. */}
        <ObserverAccessProvider>
          <FeatureFlagsProvider>
            <ClassicUiFallback />
            {/* A new user is set up before anything else is read for them. */}
            <OnboardingGate>
              {/* Before the workspaces are listed, so that one a link let the user in to is among them. */}
              <ShareLinkGate>
                <WorkspacesProvider>
                  <UnreadProvider>
                    <WorkspaceSummariesProvider>
                      <UserPreferencesProvider>
                        <RecentChatsProvider>
                          <ChatSessionsProvider>
                            <OutputsFeedProvider>
                              <GatekeeperAppsProvider>
                                {/* Around the sidebar and the pages both, as what is pinned is dragged from one to the other. */}
                                <PinDragProvider>
                                  <FeedbackReportsProvider>
                                    <AppFrame />
                                  </FeedbackReportsProvider>
                                </PinDragProvider>
                                {/* Which Cloudflare account to bill, asked wherever the user is. */}
                                <BillingAccountPrompt />
                              </GatekeeperAppsProvider>
                            </OutputsFeedProvider>
                          </ChatSessionsProvider>
                        </RecentChatsProvider>
                      </UserPreferencesProvider>
                    </WorkspaceSummariesProvider>
                  </UnreadProvider>
                </WorkspacesProvider>
              </ShareLinkGate>
            </OnboardingGate>
          </FeatureFlagsProvider>
        </ObserverAccessProvider>
      </RpcGate>
    </SiteFrame>
  ),
})

// Back to the old UI for a user the `workshop-frontend-experimental` flag is off for (see `useClassicUiFallback`).
const ClassicUiFallback = () => {
  useClassicUiFallback()
  return null
}

// How many of the latest workspaces the sidebar lists while it has nothing pinned and no recent chats.
const FALLBACK_WORKSPACES = 8

const absolute = (href: string) => new URL(href, window.location.origin).href

/**
 * The frame, laid out for the page the URL names (see `AppShell`): beside a chat or a workspace's
 * page, what it names there (`?open=`); as an item's own page (an app's, or one in the library), the item alone. Both are the same card, so going from
 * one to the other keeps what is in it running. A link to one gadget (`/gadget/<urlId>`)
 * is laid out as an app's page, the gadget opened by its link alone (`GadgetLinkPane`).
 *
 * On a narrow screen there is room for one thing at a time (see `NarrowShell`): the sidebar is
 * beneath the page, and what is beside a chat comes over it.
 */
const AppFrame = () => {
  const { user } = useApi()
  const avatarUrl = useOwnAvatar()
  const config = useServerConfig()
  const connection = useConnectionNotice()!
  const connectionState = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  const workspacesState = useWorkspaces()
  const unread = useUnread()
  const looks = useWorkspaceLooks()
  const summaries = useWorkspaceSummaries()
  const preferences = usePreferences()
  const navigate = useNavigate()
  const router = useRouter()
  const aside = useAsideNavigation()
  // Where the user is within a gadget shown, which the address names (`?at=`).
  const spot = useSpotAddress()
  // Asked first where the reload to the classic design would lose something unsent.
  const [askingClassic, setAskingClassic] = useState(false)
  const { workspaceId: addressedWorkspace } = useParams({ strict: false })
  // A workspace's pages read their address as its id, whichever it names it by, but for a url id
  // this browser is yet to learn (`workspaceUrlIds`), as a link followed for the first time has:
  // that is no workspace the frame knows, so nothing of its pages is laid out, and nothing is read
  // or kept by it, until what is shown in the page's place has found which it is and come back
  // by its id (`WorkspaceUrlIdPage`).
  const unresolved = addressedWorkspace !== undefined && isUrlId(addressedWorkspace) ? addressedWorkspace : undefined
  const pathWorkspaceId = unresolved === undefined ? addressedWorkspace : undefined
  // Its address names it by its url id from as soon as that is known.
  useWorkspaceAddress(pathWorkspaceId)
  const [prefs] = useState(readLayoutPrefs)
  const narrow = useNarrowScreen()
  // Whether the deployment's own settings are listed after the user's.
  const admin = useIsAdmin()
  // The logos on the sidebar's connect button, once the services are read.
  const { state: connectionsState, accountsSnapshot } = useConnections()
  const connectionLogos = connectionsState.status === 'ready' ? sidebarConnections(connectionsState.connections) : undefined
  const { expired: expiredAccounts, notice: expiredNotice, dismissNotice: dismissExpiredNotice } = useExpiredAccounts(accountsSnapshot)
  const gatekeeperApps = useGatekeeperApps()
  const feedbackCount = useFeedbackReportCount()
  const feedbackShown = useFeedbackReportsShown()
  const reportFeedback = useReportFeedback()

  const homePage = useMatch({ from: '/_app/', shouldThrow: false })
  const workspaceMatch = useMatch({ from: '/_app/workspace/$workspaceId/', shouldThrow: false })
  const chatMatch = useMatch({ from: '/_app/workspace/$workspaceId/chat/$chatId', shouldThrow: false })
  const workspacePage = unresolved === undefined ? workspaceMatch : undefined
  const chatPage = unresolved === undefined ? chatMatch : undefined
  // A new chat in a workspace is home, with the workspace chosen.
  const newChatIn = homePage?.search.workspace
  const workspaceId = pathWorkspaceId ?? newChatIn
  const appPage = useMatch({ from: '/_app/app/$itemId', shouldThrow: false })
  const libraryItemPage = useMatch({ from: '/_app/library/$itemId', shouldThrow: false })
  const libraryPage = useMatch({ from: '/_app/library/', shouldThrow: false })
  // The templates are come to from the library, and are part of it.
  const templatesPage = useMatch({ from: '/_app/library/templates/', shouldThrow: false })
  const templatePage = useMatch({ from: '/_app/library/templates/$templateId', shouldThrow: false })
  const workspacesPage = useMatch({ from: '/_app/workspaces', shouldThrow: false })
  const gatekeeperAppPage = useMatch({ from: '/_app/apps/$appId', shouldThrow: false })
  const connectionsPage = useMatch({ from: '/_app/connections', shouldThrow: false })
  const settingsPage = useMatch({ from: '/_app/settings', shouldThrow: false })
  const feedbackPage = useMatch({ from: '/_app/feedback', shouldThrow: false })
  // A tool's app is one of the settings, listed with their parts.
  const inSettings = settingsPage !== undefined || gatekeeperAppPage !== undefined
  const itemPage = appPage ?? libraryItemPage
  const pageItem = itemPage && parseItemPageId(itemPage.params.itemId)
  // A link to one gadget (`/gadget/<urlId>`), which opens it alone, and nothing else of its
  // workspace (`GadgetLinkPane`), which the link does not say: the route takes only url ids.
  const linkPage = useMatch({ from: '/_app/gadget/$urlId', shouldThrow: false })
  // The page is an item, or a linked gadget, on its own.
  const ownPage = pageItem !== undefined || linkPage !== undefined
  // The workspace that is open, whose title and the viewer's role in it are kept live. Not a
  // linked gadget's, which the link page leaves unopened.
  useLiveWorkspace(workspaceId ?? pageItem?.workspaceId)
  useRecordVisit(
    pageItem?.ref.kind === 'output'
      ? { kind: 'output', workspaceId: pageItem.workspaceId, workpieceId: pageItem.ref.workpieceId }
      : workspaceId !== undefined
        ? { kind: 'workspace', workspaceId }
        : undefined,
  )

  // Beside a chat, a chat that is still to be made, or a workspace's own page: which is named.
  const besideOf: { workspaceId: string; open: string | undefined } | undefined = chatPage
    ? { workspaceId: chatPage.params.workspaceId, open: chatPage.search.open }
    : newChatIn !== undefined
      ? { workspaceId: newChatIn, open: homePage?.search.open }
      : workspacePage && { workspaceId: workspacePage.params.workspaceId, open: workspacePage.search.open }
  const chatId = chatPage?.params.chatId
  const chatRef = chatPage && { workspaceId: chatPage.params.workspaceId, chatId: chatPage.params.chatId }
  // The page that has its workspace's library to show beside it: a chat, or the workspace's own or
  // a chat still to be made in it, where what was made is shown as it stands, with no chat's changes.
  const besideRef: BesideRef | undefined = chatRef ?? (besideOf && { workspaceId: besideOf.workspaceId })
  // Where what is shown comes from: the page it is beside, or the chat an item's own page names,
  // which says what the item is (a file's name and type) and where its bytes are.
  const pageChatId = itemPage?.search.chat
  const shownFrom = besideRef ?? (pageItem && pageChatId !== undefined ? { workspaceId: pageItem.workspaceId, chatId: pageChatId } : undefined)
  const named = besideOf && parseAsideRef(besideOf.open)
  // Record outputs opened beside a chat or workspace (`?open=`) too so apps, docs, sheets, and
  // slides build visit frecency alongside workspaces rather than only on standalone `/app/<id>`.
  useRecordVisit(
    besideOf && named?.kind === 'output'
      ? { kind: 'output', workspaceId: besideOf.workspaceId, workpieceId: named.workpieceId }
      : undefined,
  )
  const library = useChatLibrary(shownFrom)
  const { items, known } = library
  const sharedLibrary = useMemo(
    () => (shownFrom !== undefined ? { key: chatLibraryKey(shownFrom.workspaceId, shownFrom.chatId), library } : null),
    [shownFrom?.workspaceId, shownFrom?.chatId, library],
  )

  // Full screen is in the address (`#fullscreen`, as the old Workshop had it), so that it can be
  // bookmarked and comes back on a reload; going anywhere leaves it behind, as the hash goes. Going
  // full screen is a step Back undoes, and leaving it goes back over that step, so that it leaves
  // no second one the same; one opened as it is, from a bookmark, is left in place. It fills the
  // window with an item's page, or with what is shown beside a chat or a workspace.
  const hashed = useLocation({ select: (location) => location.hash === FULL_SCREEN })
  const [setFullScreen] = useState(() => (on: boolean) => {
    const { hash, state } = router.state.location
    if ((hash === FULL_SCREEN) === on) return
    if (!on && state.fullScreenHere) return router.history.back()
    // What the page was opened as goes with it; not what says the step before it was where it was
    // opened from, which the step to full screen never is.
    const { chatTitle, fromLibrary, fromLibraryTab, fromLibraryQuery } = state
    const opened = { chatTitle, fromLibrary, fromLibraryTab, fromLibraryQuery }
    void router.navigate({ to: '.', search: true, params: true, hash: on ? FULL_SCREEN : undefined, replace: !on, state: on ? { ...opened, fullScreenHere: true } : opened })
  })
  const pathname = useLocation({ select: (location) => location.pathname })
  // A narrow screen is filled already.
  const fillable = !narrow && (ownPage || (besideOf !== undefined && named !== undefined))
  const fullScreen = fillable && hashed
  // What is shown beside a chat or a workspace taking all of the page's room, from the divider
  // dragged all the way over, as the chat has it still. Left behind with the page, as full screen is.
  const [expandedAt, setExpandedAt] = useState<string>()
  const [setExpanded] = useState(() => (on: boolean) => setExpandedAt(on ? router.state.location.pathname : undefined))
  const expandable = !narrow && besideOf !== undefined && named !== undefined
  if (expandedAt !== undefined && (expandedAt !== pathname || !expandable)) setExpandedAt(undefined)
  const expanded = expandable && expandedAt === pathname
  // The sidebar out over a narrow screen, which, like full screen, is left behind with the page:
  // going anywhere puts it away.
  const [sidebarAt, setSidebarAt] = useState<string>()
  // Search is open, over whatever page it was opened from.
  const [searching, setSearching] = useState(false)
  const sidebarOpen = sidebarAt === pathname
  const leaveSidebar = () => setSidebarAt(undefined)
  // Up from an item's own page on a narrow screen, to what it is in: the chat it was shown from,
  // or the Library page it was opened from, or else its workspace's library.
  const up = () => {
    if (!pageItem) return
    if (pageChatId !== undefined) return void navigate({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId: pageItem.workspaceId, chatId: pageChatId } })
    if (router.state.location.state.fromLibrary) {
      const fromTab = router.state.location.state.fromLibraryTab
      const fromQuery = router.state.location.state.fromLibraryQuery
      const search = fromTab || fromQuery
        ? { ...(fromTab ? { tab: fromTab } : {}), ...(fromQuery ? { q: fromQuery } : {}) }
        : undefined
      return void navigate({ to: '/library', search })
    }
    void navigate({ to: '/workspace/$workspaceId', params: { workspaceId: pageItem.workspaceId }, search: { tab: 'library' } })
  }

  // Its own page, as everyone sees it: a file names the chat it was sent in, which its bytes are
  // fetched through, and an output names none, as a chat's changes are only beside that chat.
  // A gadget names the spot it is shown at, so that whoever follows the link sees what was looked at.
  // A connection has no page here: it is linked to at its service.
  const linkTo = (inWorkspace: string, item: AsideItem, fromChat: number | undefined) => {
    const page = pageOf(inWorkspace, item)
    if (!page) return item.kind === 'connection' ? item.connection.url : undefined
    return absolute(router.buildLocation({
      ...page,
      search: { chat: item.kind === 'file' ? fromChat : undefined, at: item.kind === 'output' && item.output.type === 'gadget' ? spot.anchor : undefined },
    }).href)
  }

  // A gadget's own settings, which the way back from comes back to. Only for whoever may build in
  // its workspace, which they are about; the server checks again.
  const builds = (inWorkspace: string) =>
    workspacesState.status === 'ready' && workspacesState.workspaces.some(({ id, role }) => id === inWorkspace && role !== 'use')
  const openSettings = (output: AsideOutput, title: string, pickingIcon = false) => {
    const page = { to: '/app/$itemId/settings', params: { itemId: itemPageId(output.workspaceId, { kind: 'output', workpieceId: output.workpieceId }) } } as const
    const asked = pickingIcon ? Date.now() : undefined
    // Asked for where they are already shown, as to change its icon again, it is the same step of
    // the history: where it was come to from, and its tab, stay as they are.
    if (router.state.location.pathname === router.buildLocation(page).pathname) {
      return navigate({ to: '.', search: (search: Record<string, unknown>) => search, state: (state) => ({ ...state, pickingIcon: asked }), replace: true })
    }
    // To change its icon is asked from the sidebar, wherever the user is, so the way back from
    // there is to the gadget, not a step back, unless the gadget is where they are.
    const onItem = itemPage?.params.itemId === page.params.itemId
    return navigate({ ...page, search: {}, state: { fromItem: !pickingIcon || onItem, gadgetTitle: title, pickingIcon: asked } })
  }
  // The chat an update from a gadget's template was proposed in, with the gadget beside it, showing it.
  const openUpdate = (output: AsideOutput, chatId: number) =>
    navigate({
      to: '/workspace/$workspaceId/chat/$chatId',
      params: { workspaceId: output.workspaceId, chatId },
      search: { open: formatAsideRef({ kind: 'output', workpieceId: output.workpieceId }) },
    })

  // A chat in a workspace with `open` beside it, remembered as what it last showed, and a new one
  // there, greeted by the item's name: where an item's Chat goes.
  const openChatWith = (inWorkspace: string, open: string, chat: { id: number; title?: string }) => {
    rememberShown(preferences, inWorkspace, chat.id, open)
    void navigate({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId: inWorkspace, chatId: chat.id }, search: { open }, state: { chatTitle: chat.title } })
  }
  const newChatWith = (inWorkspace: string, open: string, gadgetTitle: string) =>
    navigate({ to: '/', search: { workspace: inWorkspace, open }, state: { gadgetTitle } })

  let asideElement: ReactNode = null
  // What is shown beside the page takes all of its room from the divider dragged all the way over.
  let expandAside: (() => void) | undefined
  if (itemPage && pageItem) {
    const { workspaceId: pageWorkspaceId, ref } = pageItem
    const { chat: fromChat } = itemPage.search
    // As it is kept: the chat it was opened from is only the way back to it.
    const item = keptVersion(asideItemFor(pageWorkspaceId, ref, fromChat, known))
    const open = formatAsideRef(ref)
    // Opened from beside the chat, going back is back there as it was; opened with a chat named
    // otherwise, such as by a link, it is going to that chat with it beside it.
    const openedHere = router.state.location.state.fromChat === true
    const toChat = (chat: { id: number; title?: string }) => openChatWith(pageWorkspaceId, open, chat)
    asideElement = (
      <AsidePane
        placement="page"
        item={item}
        spot={spot}
        link={linkTo(pageWorkspaceId, item, fromChat)}
        fullScreen={fullScreen}
        onFullScreenChange={setFullScreen}
        narrow={narrow}
        onOpenSettings={builds(pageWorkspaceId) ? openSettings : undefined}
        onUpdateProposed={openUpdate}
        // Its workspace's library, which it was one of; in place, as it is no longer there to go back to.
        onDeleted={() => navigate({ to: '/workspace/$workspaceId', params: { workspaceId: pageWorkspaceId }, search: { tab: 'library' }, replace: true })}
        // On a narrow screen, where it is beside nothing, it goes up.
        onBack={narrow ? up : undefined}
        fromChat={fromChat === undefined ? undefined : { chatId: fromChat, onBack: openedHere ? () => router.history.back() : () => toChat({ id: fromChat }) }}
        onOpenChat={toChat}
        onNewChat={(gadgetTitle) => newChatWith(pageWorkspaceId, open, gadgetTitle)}
      />
    )
  } else if (linkPage) {
    const { urlId } = linkPage.params
    asideElement = (
      <GadgetLinkPane
        // Keyed, so that one link's gadget is never shown as another's.
        key={urlId}
        urlId={urlId}
        // Its own address, which the old UI opens too, at the spot it is at.
        address={absolute(router.buildLocation({ to: '/gadget/$urlId', params: { urlId }, search: { at: spot.anchor } }).href)}
        spot={spot}
        fullScreen={fullScreen}
        onFullScreenChange={setFullScreen}
        narrow={narrow}
        onBack={narrow ? () => void navigate({ to: '/' }) : undefined}
      />
    )
  } else if (besideOf && named) {
    const item = asideItemFor(besideOf.workspaceId, named, chatId, known)
    const { workspaceId: besideWorkspaceId } = besideOf
    const page = pageOf(besideWorkspaceId, item)
    expandAside = () => setExpanded(true)
    asideElement = (
      <AsidePane
        placement="beside"
        item={item}
        spot={spot}
        link={linkTo(besideWorkspaceId, item, chatId)}
        fullScreen={fullScreen}
        onFullScreenChange={setFullScreen}
        narrow={narrow}
        onUpdateProposed={openUpdate}
        onDeleted={aside.hide}
        onHide={aside.hide}
        // The library's button, which is here while the pane is open, and in the chat's header while it is not.
        choices={{ items, onSelect: (key) => aside.show(key, { workspaceId: besideWorkspaceId, chatId }) }}
        expanded={expanded}
        onShrink={() => setExpanded(false)}
        onExpand={() => setExpanded(true)}
        // A chat, or one about to be: a workspace's own page is not.
        besideChat={workspacePage === undefined}
        // Its page names the chat, which it goes back to, and a file is fetched through.
        onOpenPage={page && (() => navigate({ ...page, search: { chat: chatId }, state: { fromChat: true } }))}
      />
    )
  }

  // The viewer's recent chats, each with its workspace, for whoever is in it.
  const recentChats = useRecentChats()
  // Each workspace the user is in is listed by its title and when it was last active, or what waits
  // on the user in it (its gadgets that ask something, and its chats that wait), and marked while
  // it has anything unread, and while its chats are not kept up to date.
  const joined = workspacesState.status === 'ready' ? joinedWorkspaces(workspacesState.workspaces) : []
  const joinedById = new Map(joined.map((workspace) => [workspace.id, workspace]))
  const workspaceHref = (id: string) => router.buildLocation({ to: '/workspace/$workspaceId', params: { workspaceId: id } }).href
  const sidebarWorkspaceOf = (workspace: (typeof joined)[number]): SidebarWorkspace => {
    const { id, lastActive } = workspace
    const title = workspaceTitle(workspace)
    return {
      id,
      title,
      workspaceLabel: workspaceLabel(title),
      workspaceLook: looks[id],
      subtitle: formatActivity(lastActive),
      attention: waitingWords(waitingCountsOf(summaries.workspaces.get(id), recentChats.waiting.get(id) ?? 0)),
      unread: unread?.totals.workspaces.has(id),
      chatsPaused: chatsPaused(workspace),
      href: workspaceHref(id),
      pinned: workspace.pinned === true,
      muted: isWorkspaceMuted(workspace),
    }
  }
  const recentById = new Map(recentChats.chats.map((chat) => [chat.key, chat]))
  const chatHref = (inWorkspace: string, chat: number) => router.buildLocation({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId: inWorkspace, chatId: chat } }).href
  // A chat open that is not among them is listed first while it is, faintly until something is said in it.
  const openedTitle = useLocation({ select: (location) => location.state.chatTitle })
  const ghosts = useGhostChats(
    chatPage && { workspaceId: chatPage.params.workspaceId, chatId: chatPage.params.chatId, title: openedTitle },
    (key) => recentById.has(key),
  )
  const ghostById = new Map(ghosts.map((ghost) => [ghost.key, ghost]))
  const ghostChatOf = (ghost: GhostChat): SidebarChat[] => {
    const workspace = joinedById.get(ghost.workspaceId)
    if (!workspace) return []
    return [{
      id: ghost.key,
      workspaceId: ghost.workspaceId,
      title: chatTitle({ title: ghost.title ?? '' }),
      workspaceTitle: workspaceTitle(workspace),
      workspaceLabel: workspaceLabel(workspaceTitle(workspace)),
      workspaceLook: looks[workspace.id],
      preview: ghost.preview,
      previewLoading: ghost.loading,
      speaker: ghost.speaker,
      working: ghost.working,
      workspaceMuted: isWorkspaceMuted(workspace),
      workspacePinned: workspace.pinned === true,
      ghost: ghost.fresh ? 'active' : 'quiet',
      href: chatHref(ghost.workspaceId, ghost.chatId),
      workspaceHref: workspaceHref(ghost.workspaceId),
    }]
  }
  const sidebarChats: SidebarChat[] = [...ghosts.flatMap(ghostChatOf), ...recentChats.chats.flatMap((chat) => {
    const workspace = joinedById.get(chat.workspaceId)
    if (!workspace) return []
    const author = chat.latest?.author
    return [{
      id: chat.key,
      workspaceId: chat.workspaceId,
      title: chatTitle(chat),
      workspaceTitle: workspaceTitle(workspace),
      workspaceLabel: workspaceLabel(workspaceTitle(workspace)),
      workspaceLook: looks[workspace.id],
      preview: chat.latest?.text,
      // A chat's own assistant is not named: it is whose the chat is.
      speaker: author?.type === 'user' ? (author.id === user.id ? 'You' : author.name) : undefined,
      working: chat.working,
      unread: chat.unread,
      pinned: chat.pinned,
      muted: chat.muted,
      workspaceMuted: isWorkspaceMuted(workspace),
      workspacePinned: workspace.pinned === true,
      href: chatHref(chat.workspaceId, chat.chatId),
      workspaceHref: workspaceHref(chat.workspaceId),
    }]
  })]
  // The pinned workspaces; with nothing pinned and no recent chats to list either, the latest
  // workspaces, as the sidebar had before there were chats in it.
  const { pinnedApps: pinnedAppRefs, pinOrder } = usePreferencesSnapshot()
  const pinnedWorkspaces = joined.filter(({ pinned }) => pinned).map(sidebarWorkspaceOf)
  // The apps pinned, as the library has them, or as they were pinned until it has read them; one
  // it no longer has is not shown. Only what was made as a format has an icon: an app has none.
  // Each is drawn as the gadget has it, or until the library says, as it was pinned.
  const gadgetLook = useGadgetLooks()
  const { library: outputs, catchingUp: libraryCatchingUp } = useLibrarySnapshot()
  const readOutputs = outputs.status === 'ready' ? outputs.outputs : undefined
  const listedOutputs = !libraryCatchingUp ? readOutputs : undefined
  const pinnedApps = pinnedAppRefs.flatMap((ref) => {
    const found = readOutputs?.find((output) => output.workspaceId === ref.workspaceId && output.workpieceId === ref.workpieceId)
    if (readOutputs && !found) return []
    const page = found ? outputPage(found) : itemPageTo(ref.workspaceId, { kind: 'output', workpieceId: ref.workpieceId }, ref.icon === undefined)
    const app: PinnedApp = { id: appPinKey(ref), title: found ? outputTitle(found) : ref.title || 'Untitled', icon: found ? found.output?.icon : ref.icon, look: gadgetLook(ref) ?? ref.look, href: router.buildLocation(page).href }
    return [{ app, page }]
  })
  // Everything pinned, workspaces and apps among each other, in the user's order: what it does not
  // have was pinned since, and comes first.
  const pins = orderStarred<{ id: string; pin: SidebarPin }>([
    ...pinnedWorkspaces.map((workspace) => ({ id: workspacePinKey(workspace.id), pin: { kind: 'workspace' as const, workspace } })),
    ...pinnedApps.map(({ app }) => ({ id: app.id, pin: { kind: 'app' as const, app } })),
  ], pinOrder)
  const pinKeys = pins.map(({ id }) => id)
  const selectedAppId = pageItem?.ref.kind === 'output' ? appPinKey({ workspaceId: pageItem.workspaceId, workpieceId: pageItem.ref.workpieceId }) : undefined
  const workspaces = pins.length === 0 && sidebarChats.length === 0 && recentChats.known
    ? joined.slice(0, FALLBACK_WORKSPACES).map(sidebarWorkspaceOf)
    : []
  const selectedChatId = chatPage ? recentChatKey(chatPage.params.workspaceId, chatPage.params.chatId) : undefined
  // Where a report filed from the user's own menu is from: the workspace that is open, the chat in
  // it, and the gadget shown beside it or on its own page.
  // A chat's and an app's settings are pages beside theirs: a report from one is from that chat or app.
  const chatSettingsPage = useMatch({ from: '/_app/workspace/$workspaceId/chat/$chatId_/settings', shouldThrow: false })
  const appSettingsPage = useMatch({ from: '/_app/app/$itemId_/settings', shouldThrow: false })
  const settingsItem = appSettingsPage && parseItemPageId(appSettingsPage.params.itemId)
  // Home's workspace as Home takes it (routes/_app/index.tsx): one not listed among those a chat can
  // start in is none, once the list is read, so that a report from there names no workspace the
  // page does not show.
  const homeIn = newChatIn !== undefined && (workspacesState.status === 'loading' ||
    (workspacesState.status === 'ready' && workspacesState.workspaces.some(({ id, role }) => id === newChatIn && role !== 'use')))
    ? newChatIn : undefined
  const reportWorkspaceId = pathWorkspaceId ?? homeIn ?? pageItem?.workspaceId ?? settingsItem?.workspaceId
  const reportWorkspace = reportWorkspaceId === undefined ? undefined
    : workspacesState.status === 'ready' ? workspacesState.workspaces.find(({ id }) => id === reportWorkspaceId) : undefined
  // A file on its own page is read through the chat it came in, which the report keeps.
  const reportChatId = chatPage?.params.chatId ?? chatSettingsPage?.params.chatId
    ?? (pageItem?.ref.kind === 'file' ? pageChatId : undefined)
  const reportOutputRef = named?.kind === 'output' ? named
    : pageItem?.ref.kind === 'output' ? pageItem.ref
      : settingsItem?.ref.kind === 'output' ? settingsItem.ref : undefined
  // A worktree is no gadget a report can name: the report keeps its chat and workspace instead.
  const reportOutput = reportOutputRef && known.find((item) => item.key === formatAsideRef(reportOutputRef))
  const reportGadget = reportOutput?.kind === 'output' && reportOutput.output.type === 'worktree' ? undefined : reportOutputRef?.workpieceId
  // A chat or a gadget is named only with its workspace: one Home left out takes them with it.
  const reportContext = reportWorkspaceId === undefined ? {} : {
    workspace: { id: reportWorkspaceId, access: reportAccessOf(reportWorkspace), title: reportWorkspace?.title },
    ...(reportChatId !== undefined && { chatId: reportChatId }),
    ...(reportGadget !== undefined && { gadgetId: reportGadget }),
  }
  // Each puts the sidebar away on a narrow screen, even where it goes to the page it is over.
  const openWorkspace = (id: string) => {
    leaveSidebar()
    // What is shown beside one of the workspace's pages stays beside its own.
    const open = besideOf?.workspaceId === id ? carryAside(preferences, besideOf.open, { workspaceId: id }) : undefined
    void navigate({ to: '/workspace/$workspaceId', params: { workspaceId: id }, search: { open } })
  }
  const openChat = (chat: SidebarChat) => {
    const recent = recentOf(chat) ?? ghostById.get(chat.id)
    const parsedId = recent ? recent.chatId : Number(chat.id.slice(chat.workspaceId.length + 1))
    if (!Number.isFinite(parsedId)) return
    const targetWorkspaceId = recent ? recent.workspaceId : chat.workspaceId
    const targetTitle = recent ? recent.title : chat.title
    leaveSidebar()
    const open = besideOf?.workspaceId === targetWorkspaceId ? carryAside(preferences, besideOf.open, { workspaceId: targetWorkspaceId, chatId: parsedId }) : undefined
    void navigate({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId: targetWorkspaceId, chatId: parsedId }, search: { open }, state: { chatTitle: targetTitle } })
  }
  const setPinned = useSetWorkspacePinned()
  const setWorkspaceMuted = useSetWorkspaceMuted()
  // What a sidebar menu asked for and could not be done, said under the list until the next.
  const [sidebarProblem, setSidebarProblem] = useState<string>()
  const attempt = (what: string, act: () => Promise<unknown> | void) => {
    if (connection.blocked()) return
    setSidebarProblem(undefined)
    Promise.resolve().then(act).catch((error: unknown) => setSidebarProblem(`Couldn’t ${what}: ${error instanceof Error ? error.message : String(error)}`))
  }
  const recentOf = (chat: SidebarChat) => recentById.get(chat.id)
  const sidebarActions: SidebarActions = {
    onOpenWorkspace: (id) => openWorkspace(id),
    onPinWorkspace: (id, pinned, at = 0) => attempt(pinned ? 'pin the workspace' : 'unpin the workspace', () => {
      // Where it was dropped among the pinned as they are shown, else first, as the latest pinned is.
      keepPinOrder(preferences, withPinAt(pinKeys, workspacePinKey(id), pinned, at))
      return setPinned(id, pinned)
    }),
    onMuteWorkspace: (id, mute) => attempt(mute === false ? 'unmute the workspace' : 'mute the workspace', () => setWorkspaceMuted(id, mute)),
    onMarkWorkspaceRead: unread === null ? undefined : (id) => attempt('mark the workspace read', () => unread.markWorkspaceRead(id)),
    onNewChat: (id) => {
      leaveSidebar()
      void navigate({ to: '/', search: { workspace: id } })
    },
    // A ghost too, which is then listed as the pinned are.
    onPinChat: (chat, pinned) => {
      const found = recentOf(chat) ?? ghostById.get(chat.id)
      if (found) recentChats.setPinned({ key: found.key, title: found.title ?? '' }, pinned)
    },
    onMuteChat: (chat, muted) => attempt(muted ? 'mute the chat' : 'unmute the chat', () => {
      const recent = recentOf(chat)
      return recent && recentChats.setMuted(recent, muted)
    }),
    onHideChat: (chat) => {
      const recent = recentOf(chat)
      if (recent) recentChats.hide(recent)
    },
    onPinApp: ({ id, title, icon, look }, pinned, at = 0) => {
      const ref = appOfPinKey(id)
      if (!ref) return
      if (setAppPinned(preferences, { ...ref, title, icon, look }, pinned, listedOutputs)) {
        keepPinOrder(preferences, withPinAt(pinKeys, id, pinned, at))
      }
    },
    changeAppIcon: ({ id, title }) => {
      const ref = appOfPinKey(id)
      if (!ref || !builds(ref.workspaceId)) return undefined
      return () => {
        leaveSidebar()
        void openSettings({ ...ref, type: 'gadget' }, title, true)
      }
    },
  }
  const openPinnedApp = (id: string) => {
    const found = pinnedApps.find(({ app }) => app.id === id)
    if (!found) return
    leaveSidebar()
    void navigate(found.page)
  }
  const notice = workspacesState.status === 'failed' ? `Couldn’t load workspaces: ${workspacesState.message}` : sidebarProblem

  // The user's own menu has the settings, which are only stayed in when already there.
  const openSettingsPage = () => {
    leaveSidebar()
    if (!inSettings) void navigate({ to: '/settings', state: { settingsOpenedHere: true } })
  }
  // The settings' own sidebar leaves them again: back to where they were opened from, or home
  // when they were come to some other way.
  const toggleSettings = () => {
    leaveSidebar()
    if (!inSettings) return void navigate({ to: '/settings', state: { settingsOpenedHere: true } })
    const back = settingsExitSteps(router.state.location.state)
    if (back !== undefined) return router.history.go(-back)
    void navigate({ to: '/' })
  }
  // Beside the settings, their parts take the sidebar's place. Not on a narrow screen, where the
  // sidebar is beneath the page and the parts are the page itself.
  const settingsSidebar = (collapsed: boolean) => (
    <SettingsSidebar
      groups={settingsNavGroups(
        (section) => router.buildLocation({ to: '/settings', search: { section } }).href,
        admin,
        feedbackShown,
        gatekeeperApps.map(({ id, title, icon }) => ({ id, title, iconUrl: icon?.url, href: router.buildLocation({ to: '/apps/$appId', params: { appId: id } }).href })),
      )}
      current={gatekeeperAppPage ? appNavId(gatekeeperAppPage.params.appId) : (settingsPage?.search.section ?? FIRST_SECTION)}
      // In place, so that going back leaves the settings rather than going through their parts.
      onSelect={(id) => {
        const appId = appOfNavId(id)
        // The ids are the parts' own, which the block knows only as strings.
        if (appId === undefined && !isSettingsSection(id)) return
        atSettingsStart(router.history, router.state.location.state, () => void navigate(appId === undefined
          ? { to: '/settings', search: { section: id }, replace: true, state: true }
          : { to: '/apps/$appId', params: { appId }, replace: true, state: true }))
      }}
      onClose={toggleSettings}
      collapsed={collapsed}
      onSignOut={signOut}
    />
  )
  const {
    startLayout,
    setStartLayout,
    sidebarWorkspaceFolders,
    setSidebarWorkspaceFolders,
    sidebarAppsDock,
    setSidebarAppsDock,
    sidebarPromoteApps,
    setSidebarPromoteApps,
  } = useGadgetsIa()
  const agentsProto = useAgentsProto()
  const simulatedRuns = useSimulatedAgentRuns()
  const [expandedFolders, setExpandedFolders] = useState<string[]>()
  const effectiveExpanded = useMemo(() => {
    if (!sidebarWorkspaceFolders) return []
    if (expandedFolders !== undefined) return expandedFolders
    // Start with the current workspace (or first 2 workspaces) expanded so apps & chats are visible immediately.
    const initial = workspaceId ? [workspaceId] : joined.slice(0, 2).map(({ id }) => id)
    return initial
  }, [sidebarWorkspaceFolders, expandedFolders, workspaceId, joined])
  const folderChatsByWorkspace = useMultiWorkspaceChats(effectiveExpanded)
  const toggleFolder = (id: string) => {
    setExpandedFolders((prev) => {
      const current = prev ?? effectiveExpanded
      return current.includes(id) ? current.filter((each) => each !== id) : [...current, id]
    })
  }
  const outputsByWorkspace = useMemo(() => {
    const map = new Map<string, { app: PinnedApp; page: ReturnType<typeof outputPage> }[]>()
    for (const output of readOutputs ?? []) {
      const page = outputPage(output)
      const entry = {
        app: {
          id: appPinKey(output),
          title: outputTitle(output),
          icon: output.output?.icon,
          look: gadgetLook(output) ?? output.look,
          waiting: gadgetAsks(summaries, output.workspaceId, output.workpieceId),
          href: router.buildLocation(page).href,
        },
        page,
      }
      const list = map.get(output.workspaceId)
      if (list) list.push(entry)
      else map.set(output.workspaceId, [entry])
    }
    return map
  }, [readOutputs, gadgetLook, summaries, router])
  const openAnyApp = (id: string) => {
    for (const list of outputsByWorkspace.values()) {
      const found = list.find(({ app }) => app.id === id)
      if (found) {
        leaveSidebar()
        void navigate(found.page)
        return
      }
    }
    openPinnedApp(id)
  }
  const folderList = sidebarWorkspaceFolders
    ? {
        folders: joined.map((workspace): WorkspaceFolder => {
          const folderExpanded = effectiveExpanded.includes(workspace.id)
          const chatsState = folderChatsByWorkspace.get(workspace.id)
          const wsTitle = workspaceTitle(workspace)
          const wsLabel = workspaceLabel(wsTitle)
          const wsLook = looks[workspace.id]
          const wsMuted = isWorkspaceMuted(workspace)
          const wsHref = workspaceHref(workspace.id)
          const folderChats: SidebarChat[] | undefined = chatsState?.status === 'ready'
            ? chatsState.chats.map((chat) => ({
                id: recentChatKey(workspace.id, chat.id),
                workspaceId: workspace.id,
                title: chat.title?.trim() || 'New Chat',
                workspaceTitle: wsTitle,
                workspaceLabel: wsLabel,
                workspaceLook: wsLook,
                unread: unread?.totals.workspaces.has(workspace.id) ? undefined : undefined,
                workspaceMuted: wsMuted,
                workspacePinned: workspace.pinned === true,
                href: chatHref(workspace.id, chat.id),
                workspaceHref: wsHref,
              }))
            : undefined
          return {
            id: workspace.id,
            title: wsTitle,
            workspaceLabel: wsLabel,
            workspaceLook: wsLook,
            unread: unread?.totals.workspaces.has(workspace.id),
            muted: wsMuted,
            pinned: workspace.pinned === true,
            chatsPaused: chatsPaused(workspace),
            href: wsHref,
            expanded: folderExpanded,
            apps: outputsByWorkspace.get(workspace.id)?.map(({ app }) => ({
              ...app,
              activeRuns: agentsProto.inlineAppBadges
                ? simulatedRuns.runs.filter(
                    (run) =>
                      run.gadgetTitle === app.title &&
                      (run.status === 'working' || run.status === 'waiting'),
                  )
                : undefined,
            })),
            chats: folderChats,
            chatsLoading: folderExpanded && (!chatsState || chatsState.status === 'loading'),
            chatsError: chatsState?.status === 'error' ? chatsState.message : undefined,
          }
        }),
        newChat: {
          current: homePage !== undefined && newChatIn === undefined,
          onNewChat: () => {
            leaveSidebar()
            void navigate({ to: '/' })
          },
        },
        onToggleFolder: toggleFolder,
        onOpenWorkspace: openWorkspace,
        onSelectApp: openAnyApp,
        onStopAgentRun: simulatedRuns.stopRun,
        onApproveAgentRun: simulatedRuns.approveRun,
        onNewChat: (inWorkspace: string) => {
          leaveSidebar()
          void navigate({ to: '/', search: { workspace: inWorkspace } })
        },
      }
    : undefined
  const dockAppEntries = sidebarAppsDock
    ? (() => {
        const seen = new Set<string>()
        const entries: { app: PinnedApp; page: ReturnType<typeof outputPage> }[] = []
        for (const entry of pinnedApps) {
          if (seen.has(entry.app.id)) continue
          seen.add(entry.app.id)
          entries.push(entry)
        }
        const recentOutputs = (readOutputs ?? [])
          .filter((output) => output.output === undefined)
          .toSorted((a, b) => b.lastActive.getTime() - a.lastActive.getTime())
        for (const output of recentOutputs) {
          if (entries.length >= 6) break
          const id = appPinKey(output)
          if (seen.has(id)) continue
          seen.add(id)
          const page = outputPage(output)
          entries.push({
            app: {
              id,
              title: outputTitle(output),
              icon: output.output?.icon,
              look: gadgetLook(output) ?? output.look,
              waiting: gadgetAsks(summaries, output.workspaceId, output.workpieceId),
              href: router.buildLocation(page).href,
            },
            page,
          })
        }
        return entries.slice(0, 6)
      })()
    : undefined
  const openDockApp = (id: string) => {
    const entry = dockAppEntries?.find(({ app }) => app.id === id)
    if (!entry) return
    leaveSidebar()
    void navigate(entry.page)
  }
  const sidebar = (collapsed: boolean) => (
    <Sidebar
      user={{ name: user.name, avatarUrl }}
      pinned={pins.map(({ pin }) => pin)}
      onReorderPinned={(order) => keepPinOrder(preferences, order)}
      selectedAppId={selectedAppId}
      onSelectApp={openPinnedApp}
      folderList={folderList}
      appsDock={dockAppEntries && {
        apps: dockAppEntries.map(({ app }) => app),
        selectedAppId,
        onSelectApp: openDockApp,
        onSeeAll: () => {
          leaveSidebar()
          void navigate({ to: '/library', state: { resetLibrarySearch: Date.now() } })
        },
      }}
      promoteApps={sidebarPromoteApps}
      gadgetsIaMenu={{
        startLayout,
        onStartLayoutChange: setStartLayout,
        sidebarWorkspaceFolders,
        onSidebarWorkspaceFoldersChange: setSidebarWorkspaceFolders,
        sidebarAppsDock,
        onSidebarAppsDockChange: setSidebarAppsDock,
        sidebarPromoteApps,
        onSidebarPromoteAppsChange: setSidebarPromoteApps,
      }}
      agentsPill={agentsProto.activityPill ? (
        <AgentsActivityPill
          placement="sidebar"
          runs={simulatedRuns.runs}
          onStopRun={simulatedRuns.stopRun}
          onApproveRun={simulatedRuns.approveRun}
          onStopAll={simulatedRuns.stopAll}
          onClearFinished={simulatedRuns.clearFinished}
          onSimulateBurst={simulatedRuns.simulateBurst}
        />
      ) : undefined}
      agentsProtoMenu={{
        activityPill: agentsProto.activityPill,
        onActivityPillChange: agentsProto.setActivityPill,
        gadgetHeaderPill: agentsProto.gadgetHeaderPill,
        onGadgetHeaderPillChange: agentsProto.setGadgetHeaderPill,
        homeStrip: agentsProto.homeStrip,
        onHomeStripChange: agentsProto.setHomeStrip,
        inlineAppBadges: agentsProto.inlineAppBadges,
        onInlineAppBadgesChange: agentsProto.setInlineAppBadges,
        onSimulateBurst: simulatedRuns.simulateBurst,
      }}
      workspaces={workspaces}
      // The chat open is marked where it is listed, and its workspace only on the rail, or where it is not.
      selectedWorkspaceId={collapsed || selectedChatId === undefined || !sidebarChats.some(({ id }) => id === selectedChatId) ? workspaceId : undefined}
      // Each puts the sidebar away on a narrow screen, even where it goes to the page it is over.
      onSelectWorkspace={openWorkspace}
      chats={sidebarChats}
      selectedChatId={selectedChatId}
      onSelectChat={openChat}
      actions={sidebarActions}
      onGoHome={() => {
        leaveSidebar()
        void navigate({ to: '/' })
      }}
      logoUrl={siteLogoUrl(config)}
      announcement={config?.announcement?.trim() || undefined}
      notice={notice}
      empty={workspacesState.status === 'ready' && workspaces.length === 0
        ? {
            href: router.buildLocation({ to: '/' }).href,
            current: homePage !== undefined,
            onNewWorkspace: () => {
              leaveSidebar()
              void navigate({ to: '/' })
            },
          }
        : undefined}
      connections={connectionLogos}
      library={{
        current: [libraryPage, libraryItemPage, templatesPage, templatePage].some((match) => match !== undefined),
        waiting: totalGadgetAsks(summaries),
        onOpen: () => {
          leaveSidebar()
          void navigate({ to: '/library', state: { resetLibrarySearch: Date.now() } })
        },
      }}
      workspacesPage={{
        current: workspacesPage !== undefined,
        onOpen: () => {
          leaveSidebar()
          void navigate({ to: '/workspaces' })
        },
      }}
      connectionsPage={{
        current: connectionsPage !== undefined,
        expired: expiredAccounts.map((a) => a.vendor.displayName || a.vendorId),
        onOpen: () => {
          leaveSidebar()
          void navigate({ to: '/connections' })
        },
      }}
      settingsPage={{ current: inSettings, onOpen: openSettingsPage }}
      feedbackPage={feedbackShown ? {
        current: feedbackPage !== undefined,
        unseen: feedbackCount.count,
        // The sidebar stays behind the dialog until it goes to a page: focus goes back to its menu.
        onOpen: () => reportFeedback(reportContext, leaveSidebar),
      } : undefined}
      onSignOut={signOut}
      // Only where this page was served for the cookie the old UI's menu sets: where this app is all
      // a host serves (the dev server), clearing it would only reload this app.
      onUseClassicDesign={hasNextUiCookie(document.cookie) ? () => (unsentWork.has() ? setAskingClassic(true) : switchToClassicUi()) : undefined}
      onSearch={() => {
        leaveSidebar()
        setSearching(true)
      }}
      collapsed={collapsed}
    />
  )
  // A task's notification shows while the connection has nothing to say, and one for the chat
  // on screen does not show at all.
  const { notice: taskNotice, dismiss: dismissNotice } = useTaskNotices((inWorkspace, inChat) =>
    chatPage?.params.workspaceId === inWorkspace && chatPage.params.chatId === inChat)
  const island: ConnectionIslandState | undefined = connectionState.status !== 'hidden'
    ? connectionState
    : taskNotice
      ? {
          status: 'notified',
          kind: taskNotice.kind === 'taskCompleted' ? 'finished' : 'approval',
          title: taskNotice.chatTitle,
          onOpen: () => {
            dismissNotice(taskNotice.id)
            leaveSidebar()
            void navigate({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId: taskNotice.workspaceId, chatId: taskNotice.chatId }, state: { chatTitle: taskNotice.chatTitle } })
          },
        }
      : expiredNotice?.kind === 'expired'
        ? {
            status: 'expired',
            name: (() => {
              const vendor = expiredNotice.account.vendor.displayName || expiredNotice.account.vendorId
              const account = expiredNotice.account.description.displayName ?? expiredNotice.account.description.uniqueName
              return account ? `${vendor} (${account})` : vendor
            })(),
            onReconnect: () => {
              const id = expiredNotice.account.id
              dismissExpiredNotice()
              leaveSidebar()
              void navigate({ to: '/connections', search: { open: `account:${id}` } })
            },
          }
        : expiredNotice?.kind === 'reconnected'
          ? { status: 'reconnected', name: expiredNotice.account.vendor.displayName || expiredNotice.account.vendorId }
          : undefined
  const status = (
    <ConnectionIsland
      state={island}
      onDismiss={
        connectionState.status !== 'hidden'
          ? connection.dismiss
          : taskNotice
            ? () => dismissNotice(taskNotice.id)
            : expiredNotice
              ? dismissExpiredNotice
              : connection.dismiss
      }
    />
  )
  // A browser notification clicked opens its chat in the tab last used.
  useBrowserPushSync((path) => void router.navigate({ href: path }))
  // With nothing beside the page, what its workspace has made is offered along its far edge, and
  // picking one shows it.
  const asideChoices = besideRef && !named
    ? {
        items: items.map((item) => ({ key: item.key, title: item.title, icon: asideItemIcon(item, gadgetLook) })),
        onSelect: (key: string) => aside.show(key, besideRef),
      }
    : undefined
  const closeAside = besideOf && named ? aside.hide : undefined

  // What opening a workspace asks that no pane of its asks is the page, beside the sidebar, which
  // stays to go elsewhere by: in the item's place on its own page, else the page's. What it is in
  // place of stays under it, out of sight, so that what waits on the answer is there to have it,
  // in the same element either way, so that it is not made again as it is hidden and shown.
  const accessQuestion = usePageAccessQuestion()
  const asked = (content: ReactNode, here: boolean) => {
    const covered = here && accessQuestion !== null
    return (
      <>
        <div inert={covered} className={covered ? 'hidden' : 'contents'}>{content}</div>
        {covered && accessQuestion}
      </>
    )
  }
  // In the page's place: the page, or, where the address is yet to say which workspace it is of,
  // what finds out.
  const page = unresolved === undefined ? <Outlet /> : <WorkspaceUrlIdPage key={unresolved} urlId={unresolved} />

  // What search can do where the user is, in a workspace's chat or on its page: a new chat in the
  // workspace as the page's own button starts one, keeping what is shown beside it, and inviting
  // people, which the page's own dialog is asked for (`?invite`).
  const searchWorkspaceId = chatPage?.params.workspaceId ?? workspacePage?.params.workspaceId
  const searchNewChat = () => {
    if (searchWorkspaceId !== undefined) void navigate({ to: '/', search: { workspace: searchWorkspaceId, open: carriedOpen(besideOf?.open) } })
  }
  const searchContext: SearchContext | undefined = searchWorkspaceId === undefined
    ? undefined
    : chatPage
      ? { kind: 'chat', workspaceId: searchWorkspaceId, onNewChat: searchNewChat }
      : {
          kind: 'workspace',
          workspaceId: searchWorkspaceId,
          onNewChat: searchNewChat,
          onInvite: () => void router.navigate({ to: '.', search: (previous: Record<string, unknown>) => ({ ...previous, invite: true as const }) }),
        }

  // Over the page, whichever shell it is in: search, reached by ⌘K from either, and what is asked
  // before going to the classic design.
  const search = <>
    <AppSearch
      open={searching}
      onOpenChange={setSearching}
      connections={connectionsState.status === 'ready' ? connectionsState.connections : []}
      context={searchContext}
    />
    <SwitchDesignDialog open={askingClassic} onConfirm={switchToClassicUi} onCancel={() => setAskingClassic(false)} />
  </>

  if (narrow) {
    return (
      <>
      <NarrowShell
        sidebar={{
          content: sidebar(false),
          open: sidebarOpen,
          onOpenChange: (open) => setSidebarAt(open ? router.state.location.pathname : undefined),
          // On the pages the sidebar goes to. Those further in have their way up already, such as
          // a chat's workspace crumb, or an item's own back button.
          // The settings' list of parts is one of them; a part has its way back to the list.
          button: [homePage, workspacePage, unresolved, libraryPage, workspacesPage, connectionsPage, feedbackPage?.search.report === undefined ? feedbackPage : undefined, settingsPage?.search.section === undefined ? settingsPage : undefined].some((match) => match !== undefined),
        }}
        status={status}
        aside={ownPage ? undefined : asideElement}
      >
        <ChatLibraryContext value={sharedLibrary}>
          {asked(ownPage ? asideElement : page, true)}
        </ChatLibraryContext>
      </NarrowShell>
      {search}
      </>
    )
  }

  return (
    <>
    <AppShell
      sidebar={inSettings ? settingsSidebar : sidebar}
      status={status}
      initialSidebar={prefs.sidebar}
      onSidebarChange={(size) => writeLayoutPrefs({ sidebar: size })}
      initialAsideShare={prefs.asideShare}
      onAsideShareChange={(asideShare) => writeLayoutPrefs({ asideShare })}
      aside={asideElement === null ? null : asked(asideElement, ownPage)}
      asideAlone={ownPage || expanded}
      asideFullScreen={fullScreen}
      onCloseAside={closeAside}
      onExpandAside={expandAside}
      asideChoices={asideChoices}
    >
      <ChatLibraryContext value={sharedLibrary}>
        {asked(page, !ownPage)}
      </ChatLibraryContext>
    </AppShell>
    {search}
    </>
  )
}
