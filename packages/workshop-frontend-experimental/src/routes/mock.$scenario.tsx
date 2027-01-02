import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createFileRoute, notFound, useNavigate } from '@tanstack/react-router'
import { asideItemFor, formatAsideRef, keptVersion, parseAsideRef } from '@/aside/asideItems'
import { AsidePane } from '@/aside/AsidePane'
import { paneFocus } from '@/aside/PaneFocus'
import { ChatLibraryContext, chatLibraryKey } from '@/aside/ChatLibraryContext'
import { libraryCount, useChatLibrary } from '@/aside/useChatLibrary'
import { ConnectionIsland } from '@/blocks/ConnectionIsland'
import { LIBRARY_PICKER, LibraryButton } from '@/blocks/LibraryButton'
import { AsideLibrary } from '@/aside/AsideLibrary'
import { LibraryList } from '@/aside/LibraryList'
import { LibrarySidebar } from '@/aside/LibrarySidebar'
import { LIBRARY_SIDEBAR_WIDTH } from '@/aside/libraryOut'
import type { ItemFocus } from '@/chat/chatItems'
import { ChatPane, type ChatPaneProps } from '@/chat/ChatPane'
import { ChatSettingsPane, type ChatSettingsTab } from '@/chat/ChatSettingsPane'
import { ChatSessionsProvider } from '@/chat/ChatSessionsProvider'
import { MockControls } from '@/chat/mock/MockControls'
import { createMockApi, MOCK_WORKSPACE_ID } from '@/chat/mock/mockApi'
import type { Scenario } from '@/chat/mock/scenario'
import { SCENARIOS } from '@/chat/mock/scenarios'
import { HeaderBubble, useNarrowScreen } from '@gadgets/ui'
import { NarrowShell } from '@/layouts/NarrowShell'
import { PageWithEnd, useEndSwapsWithAside } from '@/layouts/AppShell'
import { ApiContext } from '@/rpc/ApiContext'
import { ConnectionNotice } from '@/rpc/ConnectionNotice'
import { ConnectionNoticeContext } from '@/rpc/ConnectionNoticeContext'
import { PublicApiContext } from '@/rpc/PublicApiContext'
import { WorkspacePane, type WorkspaceTab } from '@/workspaces/WorkspacePane'
import { useLiveWorkspace } from '@/workspaces/useLiveWorkspace'
import { WorkspacesProvider } from '@/workspaces/WorkspacesProvider'
import { OutputsFeedProvider } from '@/library/OutputsFeedProvider'

/** One scripted chat: the real `ChatPane` over a fake backend, so it needs no server. */
export const Route = createFileRoute('/mock/$scenario')({
  loader: ({ params }) => {
    const scenario = SCENARIOS.find(({ id }) => id === params.scenario)
    if (!scenario) throw notFound()
    return scenario
  },
  component: MockRoute,
})

function MockRoute() {
  const scenario = Route.useLoaderData()
  const navigate = useNavigate()
  // Bumped to start the scenario again from its recorded history.
  const [attempt, setAttempt] = useState(0)

  return (
    <MockChat
      key={`${scenario.id}/${attempt}`}
      scenario={scenario}
      onSelectScenario={(id) => navigate({ to: '/mock/$scenario', params: { scenario: id } })}
      onOpenScenarios={() => navigate({ to: '/mock' })}
      onRestart={() => setAttempt((current) => current + 1)}
    />
  )
}

const MockChat = ({ scenario, onSelectScenario, onOpenScenarios, onRestart }: {
  scenario: Scenario
  onSelectScenario: (id: string) => void
  /** The list of scenarios stands in for home, where deleting the workspace, or removing it from the list, goes. */
  onOpenScenarios: () => void
  onRestart: () => void
}) => {
  // Made once, so the callbacks handed to the chat stay the same.
  const [{ session: signedIn, publicApi, overseer, notice, onSetUpConnection, onAlwaysApprove }] = useState(() => {
    const mock = createMockApi(scenario)
    return {
      ...mock,
      notice: new ConnectionNotice(),
      // What the real connect flow ends with, and what confirming a standing approval does.
      onSetUpConnection: ({ requestId }: { requestId: string }) => mock.overseer.acceptConnectionRequest(requestId, { gatekeeperId: 1 }),
      onAlwaysApprove: ({ gatekeeperId, actionKind }: Parameters<NonNullable<ChatPaneProps['onAlwaysApprove']>>[0]) =>
        mock.overseer.setAutoApprovedActionKind(gatekeeperId, actionKind),
    }
  })
  // The fake backend's connection, standing in for the app's: down for a `disconnect` step, and
  // back with a new API, as a new connection brings, which connects whatever holds stubs again.
  const [session, setSession] = useState(signedIn)
  const connectionState = useSyncExternalStore(notice.subscribe, notice.getSnapshot)

  useEffect(() => {
    overseer.onConnection = (connected) => {
      setSession((current) => connected ? { ...current, api: new Proxy(current.api, {}), reconnecting: false } : { ...current, reconnecting: true })
    }
    overseer.player.play()
    return () => {
      overseer.onConnection = undefined
      overseer.player.pause()
    }
  }, [overseer, notice])

  // As the app's gate does, before the passive effects beneath, which may ask whether it is down.
  const { reconnecting } = session
  useLayoutEffect(() => {
    if (reconnecting) notice.lost()
    else notice.restored()
  }, [notice, reconnecting])

  return (
    <ConnectionNoticeContext value={notice}>
      <ApiContext value={session}>
        <WorkspacesProvider>
          <ChatSessionsProvider>
            <OutputsFeedProvider>
              <PublicApiContext value={publicApi}>
                <MockLayout
                  onOpenScenarios={onOpenScenarios}
                  onSetUpConnection={onSetUpConnection}
                  onAlwaysApprove={onAlwaysApprove}
                  status={<ConnectionIsland state={connectionState.status === 'hidden' ? undefined : connectionState} onDismiss={notice.dismiss} />}
                >
                  <MockControls
                    scenarios={SCENARIOS}
                    scenario={scenario}
                    player={overseer.player}
                    onSelectScenario={onSelectScenario}
                    onRestart={onRestart}
                    onKeepElsewhere={() => overseer.keepElsewhere()}
                  />
                </MockLayout>
              </PublicApiContext>
            </OutputsFeedProvider>
          </ChatSessionsProvider>
        </WorkspacesProvider>
      </ApiContext>
    </ConnectionNoticeContext>
  )
}

const CHAT = { workspaceId: MOCK_WORKSPACE_ID, chatId: 0 }

/**
 * Laid out as the app lays out a chat, without the sidebar, so what it opens shows beside it. What
 * is shown is kept here rather than in the URL, which belongs to the scenario.
 */
const MockLayout = ({ onOpenScenarios, onSetUpConnection, onAlwaysApprove, status, children }: {
  onOpenScenarios: () => void
  onSetUpConnection: ChatPaneProps['onSetUpConnection']
  onAlwaysApprove: ChatPaneProps['onAlwaysApprove']
  /** Said over the chat at the top of the window, as the app's frame does: the connection island. */
  status: ReactNode
  /** Over the chat, such as the player's controls. */
  children: ReactNode
}) => {
  useLiveWorkspace(MOCK_WORKSPACE_ID)
  const [open, setOpen] = useState<string>()
  const named = parseAsideRef(open)
  // What is shown, for the handlers below, which are made once.
  const shown = useRef(open)
  useLayoutEffect(() => {
    shown.current = open
  }, [open])
  // Where the user is in a gadget shown, kept here as the app keeps it in its address (`?at=`):
  // it is that gadget's, and means nothing once another is shown.
  const [at, setAt] = useState<{ of?: string; anchor?: string }>({})
  const anchor = at.of === open ? at.anchor : undefined
  const spot = useMemo(() => ({ anchor, onChange: (next: string | undefined) => setAt({ of: open, anchor: next }) }), [open, anchor])
  const library = useChatLibrary(CHAT)
  const { known } = library
  const sharedLibrary = useMemo(() => ({ key: chatLibraryKey(CHAT.workspaceId, CHAT.chatId), library }), [library])
  // The list of what the workspace has, along the far edge while nothing is shown beside the chat,
  // or on a narrow screen as the aside, as the app has it (`useLibraryOut`); here for the visit.
  const [listOut, setListOut] = useState(true)
  // The chat's settings, in the chat's place, with nothing beside them.
  const [settings, setSettings] = useState(false)
  const [settingsTab, setSettingsTab] = useState<ChatSettingsTab>('settings')
  // The workspace's page, in the chat's place, which its crumb goes to.
  const [workspace, setWorkspace] = useState(false)
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('chats')
  const openWorkspace = () => {
    setSettings(false)
    setWorkspace(true)
  }
  // What is beside the chat, as a page of its own: the chat is gone meanwhile, as it is in the app.
  const [expanded, setExpanded] = useState(false)
  // Filling the window, beside the chat or as the page, and taking all of the chat's room beside
  // it, until another is gone to, as in the app.
  const [fullScreen, setFullScreen] = useState(false)
  const [filling, setFilling] = useState(false)
  if ((fullScreen || filling) && !named) {
    setFullScreen(false)
    setFilling(false)
  }
  const toPage = (asPage: boolean) => {
    setFullScreen(false)
    setFilling(false)
    setExpanded(asPage)
  }
  // Made once, so the chat's rows are not rendered again for them.
  const [handlers] = useState(() => ({
    onOpenAttachment: (file: { id: string }) => setOpen(formatAsideRef({ kind: 'file', fileId: file.id })),
    // Choosing to show what is shown already is coming back to it, as in the app (`useAsideNavigation`).
    onOpenOutput: (output: { workpieceId: number }) => {
      const next = formatAsideRef({ kind: 'output', workpieceId: output.workpieceId })
      if (shown.current === next) paneFocus.returned()
      setOpen(next)
    },
    onOpenConnection: ({ gatekeeperId, item }: { gatekeeperId: number; item?: string }) => setOpen(formatAsideRef({ kind: 'connection', gatekeeperId, item })),
    // What a sent message says its sender was looking at: the gadget, at that spot, as the app's chat page shows it.
    onOpenFocus: ({ gadgetId, spot: sentAt }: ItemFocus) => {
      const next = formatAsideRef({ kind: 'output', workpieceId: gadgetId })
      paneFocus.open(CHAT.workspaceId, { gadgetId, spot: sentAt })
      setOpen(next)
      if (sentAt) setAt({ of: next, anchor: sentAt.anchor })
    },
    // The scenario's chat is the one the update is proposed in: back to it from the gadget's page.
    onUpdateProposed: () => {
      setFullScreen(false)
      setFilling(false)
      setExpanded(false)
    },
    // Gone, there is nothing to show beside the chat, nor as its page.
    onDeleted: () => {
      setExpanded(false)
      setOpen(undefined)
    },
  }))

  const narrow = useNarrowScreen()
  // Nothing to expand into on a narrow screen, where it fills the window already.
  const asPage = expanded && named !== undefined && !narrow
  const libraryOut = listOut && named === undefined && !settings && !workspace && libraryCount(library) > 0
  const listShown = libraryOut && narrow && !named
  // The library's list while something is shown, which has its room, opened over the chat from its
  // header's button, or over what is shown where that fills the window, as the app has it.
  const libraryList = named && ((close: () => void) => (
    <LibraryList
      workspaceId={CHAT.workspaceId}
      library={library}
      current={formatAsideRef(named)}
      framed
      onOpen={(key) => {
        close()
        setOpen(key)
      }}
    />
  ))
  const libraryStep = useEndSwapsWithAside(libraryOut, named !== undefined)
  const list = listShown && (
    <AsideLibrary workspaceId={CHAT.workspaceId} library={library} onOpen={setOpen} onHide={() => setListOut(false)} />
  )
  const aside = list || (named && !settings && (asPage ? (
    <AsidePane
      placement="page"
      item={keptVersion(asideItemFor(CHAT.workspaceId, named, CHAT.chatId, known))}
      spot={spot}
      fullScreen={fullScreen}
      onFullScreenChange={setFullScreen}
      // Its Chat goes back to the scenario's chat, which is the only one there is.
      fromChat={{ chatId: CHAT.chatId, onBack: () => toPage(false) }}
      onOpenChat={() => toPage(false)}
      onNewChat={() => toPage(false)}
      onUpdateProposed={handlers.onUpdateProposed}
      onDeleted={handlers.onDeleted}
    />
  ) : (
    <AsidePane
      placement="beside"
      item={asideItemFor(CHAT.workspaceId, named, CHAT.chatId, known)}
      spot={spot}
      onHide={() => setOpen(undefined)}
      // The library's button, here only while what is shown fills the window, as the app has it.
      library={workspace ? undefined : { count: libraryCount(library), list: filling ? libraryList : undefined }}
      onOpenPage={() => toPage(true)}
      expanded={filling}
      onShrink={() => setFilling(false)}
      onExpand={() => setFilling(true)}
      besideChat={!workspace}
      fullScreen={fullScreen}
      onFullScreenChange={setFullScreen}
      onUpdateProposed={handlers.onUpdateProposed}
      onDeleted={handlers.onDeleted}
      narrow={narrow}
    />
  )))
  const page = (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {asPage ? null : workspace ? (
        <WorkspacePane
          workspaceId={CHAT.workspaceId}
          tab={workspaceTab}
          onTabChange={setWorkspaceTab}
          onOpenChat={() => setWorkspace(false)}
          // The scripted chats have no agent's page: its runs are the scenario's chat.
          onOpenAgent={() => setWorkspace(false)}
          onOpenItem={(item) => setOpen(item.key)}
          onNewChat={() => setWorkspace(false)}
          onRemoved={onOpenScenarios}
          // Never asked for: the scripted workspace is the viewer's to build in.
          onOpenOutput={(output) => setOpen(formatAsideRef({ kind: 'output', workpieceId: output.workpieceId }))}
          onOpenLibrary={onOpenScenarios}
        />
      ) : settings ? (
        <ChatSettingsPane
          {...CHAT}
          tab={settingsTab}
          onTabChange={setSettingsTab}
          onBack={() => setSettings(false)}
          onOpenWorkspace={openWorkspace}
          onDeleted={openWorkspace}
          onOpenItem={(item) => {
            setOpen(item.key)
            setSettings(false)
          }}
        />
      ) : (
        <ChatLibraryContext value={sharedLibrary}>
          <ChatPane
            {...CHAT}
            headerEnd={libraryOut || (named && filling) ? undefined : (
              <HeaderBubble name={LIBRARY_PICKER} origin="end">
                <LibraryButton count={libraryCount(library)} reading={library.reading} onShow={named ? undefined : () => setListOut(true)} list={libraryList || undefined} />
              </HeaderBubble>
            )}
            onOpenWorkspace={openWorkspace}
            onDeleted={openWorkspace}
            onOpenSettings={() => {
              setSettingsTab('settings')
              setSettings(true)
            }}
            onOpenAttachment={handlers.onOpenAttachment}
            onOpenOutput={handlers.onOpenOutput}
            onOpenConnection={handlers.onOpenConnection}
            onOpenFocus={handlers.onOpenFocus}
            onSetUpConnection={onSetUpConnection}
            onAlwaysApprove={onAlwaysApprove}
          />
        </ChatLibraryContext>
      )}
      {/* The player is the chat's, and would cover the end of the workspace page's header. */}
      {!workspace && children}
    </div>
  )

  // As the app is laid out on a narrow screen, without the sidebar.
  if (narrow) {
    return (
      <NarrowShell status={status} aside={aside}>
        {page}
      </NarrowShell>
    )
  }

  return (
    <div className="flex h-full p-2">
      <PageWithEnd
        endSwapsWithAside={libraryStep}
        end={libraryOut ? {
          defaultWidth: LIBRARY_SIDEBAR_WIDTH,
          onDragAway: () => setListOut(false),
          content: (
            <LibrarySidebar
              workspaceId={CHAT.workspaceId}
              library={library}
              onOpen={setOpen}
              onHide={() => setListOut(false)}
            />
          ),
        } : undefined}
        asideAlone={asPage || (filling && !narrow)}
        asideFullScreen={fullScreen && !narrow}
        aside={aside}
        onCloseAside={() => setOpen(undefined)}
        onExpandAside={named && !asPage ? () => setFilling(true) : undefined}
        status={status}
      >
        {page}
      </PageWithEnd>
    </div>
  )
}
