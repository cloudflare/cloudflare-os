import { useCallback, useRef, useState } from 'react'
import { createFileRoute, useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import { outputPage, spotFor, validateAsideParam } from '@/aside/asideItems'
import { rememberShown } from '@/aside/lastShown'
import { ChatLibraryPicker } from '@/aside/ChatLibraryPicker'
import { carryAside } from '@/aside/useAsideNavigation'
import { ChatHeader } from '@/blocks/ChatHeader'
import { RunningAgentsStrip } from '@/blocks/RunningAgentsStrip'
import { StartLauncher, type LauncherApp, type LauncherWorkspace } from '@/blocks/StartLauncher'
import { StartShortcuts, shortcutKey, type StartShortcutChoice, type StartShortcutsProps } from '@/blocks/StartShortcuts'
import { useAgentsProto } from '@/hooks/useAgentsProto'
import { useGadgetsIa } from '@/hooks/useGadgetsIa'
import { useSimulatedAgentRuns } from '@/hooks/useSimulatedAgentRuns'
import { greeting } from '@/chat/greeting'
import { NEW_CHAT_TITLE, NewChatPane } from '@/chat/NewChatPane'
import { promptFromSearch } from '@/chat/promptLink'
import { startConversation } from '@/chat/startConversation'
import { outputKey, outputTitle } from '@/library/libraryList'
import { useLibrary } from '@/library/OutputsFeedContext'
import { useSidebarPinning } from '@/library/pinnedApps'
import { startableFormats, useOutputFormats } from '@/library/useOutputFormats'
import { useUnread } from '@/notifications/UnreadContext'
import { newChatDraftKey } from '@/prefs/keptDrafts'
import { appPinKey, workspacePinKey } from '@/prefs/pinKeys'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { UpdateNotice } from '@/settings/admin/UpdateNotice'
import { leavePinOrder } from '@/workspaces/pinOrder'
import { AUTO_SHORTCUT_SLOTS, addHybridShortcut, dismissAutoShortcut, fillHybridShortcuts, orderShortcuts, reorderHybridShortcuts, setShortcutStarred } from '@/workspaces/shortcutOrder'
import { useFrequentVisits } from '@/workspaces/useFrequentVisits'
import { useRecentChats } from '@/workspaces/useRecentChats'
import { useWorkspaceLooks } from '@/workspaces/useWorkspaceLooks'
import { waitingCountsOf, waitingWords } from '@/workspaces/waitingWords'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { chatsPaused, joinedWorkspaces, workspaceTitle } from '@/workspaces/workspaceList'
import { useSetWorkspacePinned, useWorkspaces } from '@/workspaces/WorkspacesContext'
import { gadgetAsks } from '@/workspaces/WorkspaceSummaries'
import { useWorkspaceSummaries } from '@/workspaces/WorkspaceSummariesContext'
import { useOpeningDraft } from '../-useOpeningDraft'

/**
 * Where a new chat starts: in a workspace (`workspace`), with what is shown beside it (`open`, at
 * the spot `at` where it is a gadget that said where the user was in it), or in a new one; and
 * what a link to it asks for it to start with written (`prompt`).
 */
export type NewChatSearch = { format?: string; workspace?: string; open?: string; at?: string; prompt?: string }

/**
 * The start of a new conversation: in the workspace `?workspace=` names, which the picker under
 * the composer changes in place, or else in a new workspace, which sending the first message
 * creates with it. What is shown beside it (`?open=`) is the workspace's, and stays beside the
 * chat. `?format=` is what the first message asks for something as, by the format's id
 * (`document`), as the library's New menu starts one. `?prompt=` is what a link asks for the
 * composer to start with written in it, unsent, as the old Workshop's home page took it: the
 * address is home's again once it is.
 */
export const Route = createFileRoute('/_app/')({
  validateSearch: (search: Record<string, unknown>): NewChatSearch => {
    const workspace = typeof search.workspace === 'string' && search.workspace !== '' ? search.workspace : undefined
    // Only a workspace has anything to show beside it.
    const open = workspace === undefined ? undefined : validateAsideParam(search.open)
    return {
      format: typeof search.format === 'string' ? search.format : undefined,
      workspace,
      open,
      at: spotFor(search, open),
      prompt: promptFromSearch(search.prompt),
    }
  },
  component: Home,
})

function Home() {
  const { api, user } = useApi()
  const navigate = useNavigate()
  const router = useRouter()
  const preferences = usePreferences()
  const { workspaceStars, starredOutputs, starOrder, dismissedAutoShortcuts } = usePreferencesSnapshot()
  const connection = useConnectionNotice()
  const { format: formatId, workspace: namedId, open, prompt } = Route.useSearch()
  // Written in the composer as the page opens, where the page before had something to ask for,
  // or the link that was followed here does.
  const draft = useOpeningDraft(prompt)
  // Started from a gadget's page, beside the gadget, it is greeted by the gadget's name.
  const about = useRouterState({ select: ({ location }) => (open ? location.state.gadgetTitle : undefined) })
  // One the deployment does not offer starts nothing.
  const format = startableFormats(useOutputFormats(formatId !== undefined)).find(({ id }) => id === formatId)
  const workspaces = useWorkspaces()
  const setWorkspacePinned = useSetWorkspacePinned()
  const library = useLibrary()
  const sidebarOf = useSidebarPinning()
  const unread = useUnread()
  const summaries = useWorkspaceSummaries()
  const recentChats = useRecentChats()
  const looks = useWorkspaceLooks()
  // Those a chat can be started in, which one the user may only use is not.
  const startable = workspaces.status === 'ready' ? joinedWorkspaces(workspaces.workspaces) : []
  const outputs = library.status === 'ready' ? library.outputs : []
  // One that is not listed is not chosen, so what the page says is what sending does. Until the
  // list is read, the one named is taken at its word, so that a message sent meanwhile goes there.
  const startsIn = workspaces.status === 'loading' || startable.some(({ id }) => id === namedId) ? namedId : undefined
  const chosen = startable.find(({ id }) => id === startsIn)
  const frequentVisits = useFrequentVisits(startsIn === undefined)
  // The new workspace it starts in, made before it is sent where its commands are looked for or
  // a connection is added to it first, either of which needs a workspace. Until it has a chat the
  // backend leaves it out of the list (a provisional workspace), so one that is never sent leaves
  // nothing behind. Made once, however often it is asked for.
  const [made, setMade] = useState<string>()
  const making = useRef<Promise<void>>(undefined)
  const ensureWorkspace = () => {
    making.current ??= (async () => {
      const overseer = api.newWorkspace()
      try {
        setMade((await overseer.getMetadata()).id)
      } finally {
        overseer[Symbol.dispose]()
      }
    })().catch((error: unknown) => {
      making.current = undefined
      throw error
    })
    return making.current
  }
  const startIn = startsIn ?? made
  // Stable per workspace: useChatCommands reads again when it changes.
  const listCommands = useCallback(async () => {
    if (startIn === undefined) return []
    // Disposed by hand: `using` is not lowered for every browser this runs in, and Safari cannot parse it.
    const overseer = api.openWorkspace(startIn)
    try {
      return await overseer.listSlashCommands()
    } finally {
      overseer[Symbol.dispose]()
    }
  }, [api, startIn])
  // As the chat's will be, in the workspace it starts in; a new one is named once it is listed.
  const chatHeader = (
    <ChatHeader
      workspace={chosen && {
        id: chosen.id,
        title: workspaceTitle(chosen),
        label: workspaceLabel(chosen.title),
        look: looks[chosen.id],
        // What is shown beside the chat to be stays beside the workspace.
        onOpen: () => navigate({ to: '/workspace/$workspaceId', params: { workspaceId: chosen.id }, search: { open: carryAside(preferences, open, { workspaceId: chosen.id }) } }),
      }}
      title={NEW_CHAT_TITLE}
    />
  )
  const { startLayout } = useGadgetsIa()
  const { homeStrip } = useAgentsProto()
  const simulatedRuns = useSimulatedAgentRuns()
  // Starred workspaces and library items as shortcuts under the composer on the bare start page,
  // with remaining slots (up to AUTO_SHORTCUT_SLOTS) filled by backend visit frecency.
  // Left out once a workspace is chosen (`/?workspace=`), which is starting a chat there.
  let shortcuts: StartShortcutsProps | undefined
  let launcherApps: LauncherApp[] = []
  let launcherWorkspaces: LauncherWorkspace[] = []
  if (startsIn === undefined) {
    const workspaceById = new Map(startable.map((workspace) => [workspace.id, workspace]))
    const outputByKey = new Map(outputs.map((output) => [outputKey(output), output]))
    const starredWorkspaceIds = new Set(workspaceStars)
    const starredOutputKeys = new Set(starredOutputs.map(outputKey))

    const workspaceEntry = (workspace: typeof startable[number]) => {
      const title = workspaceTitle(workspace)
      const key = workspacePinKey(workspace.id)
      return {
        key,
        lastActive: workspace.lastActive.getTime(),
        shortcut: {
          kind: 'workspace' as const,
          workspace: {
            id: workspace.id,
            title,
            workspaceLabel: workspaceLabel(title),
            workspaceLook: looks[workspace.id],
            unread: unread?.totals.workspaces.has(workspace.id),
            attention: waitingWords(waitingCountsOf(summaries.workspaces.get(workspace.id), recentChats.waiting.get(workspace.id) ?? 0)),
            chatsPaused: chatsPaused(workspace),
            href: router.buildLocation({ to: '/workspace/$workspaceId', params: { workspaceId: workspace.id } }).href,
            pinned: workspace.pinned === true,
          },
        },
      }
    }

    const outputEntry = (output: typeof outputs[number]) => {
      const key = appPinKey(output)
      const page = outputPage(output)
      return {
        key,
        lastActive: output.lastActive.getTime(),
        shortcut: {
          kind: 'app' as const,
          app: {
            id: key,
            title: outputTitle(output),
            icon: output.output?.icon,
            look: output.look,
            waiting: gadgetAsks(summaries, output.workspaceId, output.workpieceId),
            href: router.buildLocation(page).href,
            pinned: sidebarOf(output).pinned,
          },
        },
      }
    }

    // Unplaced stars keep their saved order (from before `starOrder` existed), while newly starred
    // items always append via `setShortcutStarred`.
    const starredItems = [
      ...workspaceStars.flatMap((id) => {
        const workspace = workspaceById.get(id)
        return workspace ? [workspaceEntry(workspace)] : []
      }),
      ...starredOutputs.flatMap((ref) => {
        const output = outputByKey.get(outputKey(ref))
        return output ? [outputEntry(output)] : []
      }),
    ]
    const ordered = orderShortcuts(starredItems, starOrder)
    const customKeys = ordered.map(({ key }) => key)
    const candidates = [
      ...startable.map(workspaceEntry),
      ...outputs.map(outputEntry),
    ]
    const hybrid = fillHybridShortcuts({
      starred: ordered,
      candidates,
      frequentVisits,
      dismissed: dismissedAutoShortcuts,
    })
    const hybridKeys = hybrid.map(({ key }) => key)

    // Unstarred workspaces and outputs offered by "+ Add shortcut", latest active first.
    const addable: StartShortcutChoice[] = [
      ...startable
        .filter(({ id }) => !starredWorkspaceIds.has(id))
        .map((workspace) => ({
          at: workspace.lastActive.getTime(),
          choice: {
            kind: 'workspace' as const,
            key: workspacePinKey(workspace.id),
            label: workspaceTitle(workspace),
            workspaceLabel: workspaceLabel(workspaceTitle(workspace)),
            workspaceLook: looks[workspace.id],
          },
        })),
      ...outputs
        .filter((output) => !starredOutputKeys.has(outputKey(output)))
        .map((output) => ({
          at: output.lastActive.getTime(),
          choice: {
            kind: 'app' as const,
            key: appPinKey(output),
            label: outputTitle(output),
            icon: output.output?.icon,
            look: output.look,
            category: output.output ? ('other' as const) : ('app' as const),
          },
        })),
    ]
      .toSorted((a, b) => b.at - a.at)
      .map(({ choice }) => choice)

    shortcuts = {
      shortcuts: hybrid.map(({ shortcut, suggested }) => ({ ...shortcut, ...(suggested ? { suggested: true } : {}) })),
      addable,
      autoSlots: AUTO_SHORTCUT_SLOTS,
      onSelect: (shortcut) => {
        if (shortcut.kind === 'workspace') {
          void navigate({ to: '/workspace/$workspaceId', params: { workspaceId: shortcut.workspace.id } })
          return
        }
        const output = outputs.find((each) => appPinKey(each) === shortcut.app.id)
        if (output) void navigate(outputPage(output))
      },
      onAdd: (key, at) => {
        if (!connection?.blocked()) addHybridShortcut(preferences, hybridKeys, customKeys, key, at)
      },
      onKeep: (shortcut) => {
        if (!connection?.blocked()) setShortcutStarred(preferences, shortcutKey(shortcut), true)
      },
      onRemove: (shortcut) => {
        if (connection?.blocked()) return
        const key = shortcutKey(shortcut)
        if (shortcut.suggested) dismissAutoShortcut(preferences, key)
        else setShortcutStarred(preferences, key, false, undefined, undefined, { dismiss: true })
      },
      onReorder: (keys, movedKey) => {
        if (!connection?.blocked()) reorderHybridShortcuts(preferences, hybridKeys, customKeys, keys, movedKey)
      },
      onPinChange: (shortcut, pinned) => {
        if (connection?.blocked()) return
        if (shortcut.kind === 'workspace') {
          leavePinOrder(preferences, workspacePinKey(shortcut.workspace.id))
          void setWorkspacePinned(shortcut.workspace.id, pinned).catch(() => undefined)
          return
        }
        const output = outputs.find((each) => appPinKey(each) === shortcut.app.id)
        if (output) sidebarOf(output).onPinnedChange(pinned)
      },
    }

    if (startLayout !== 'default') {
      launcherApps = outputs
        .toSorted((a, b) => {
          const aApp = a.output === undefined ? 0 : 1
          const bApp = b.output === undefined ? 0 : 1
          if (aApp !== bApp) return aApp - bApp
          const aStar = starredOutputKeys.has(outputKey(a)) ? 0 : 1
          const bStar = starredOutputKeys.has(outputKey(b)) ? 0 : 1
          if (aStar !== bStar) return aStar - bStar
          return b.lastActive.getTime() - a.lastActive.getTime()
        })
        .map((output) => ({
          ...outputEntry(output).shortcut.app,
          workspaceTitle: output.workspaceTitle,
        }))
      launcherWorkspaces = startable
        .toSorted((a, b) => {
          const aStar = starredWorkspaceIds.has(a.id) ? 0 : 1
          const bStar = starredWorkspaceIds.has(b.id) ? 0 : 1
          if (aStar !== bStar) return aStar - bStar
          return b.lastActive.getTime() - a.lastActive.getTime()
        })
        .map((workspace) => workspaceEntry(workspace).shortcut.workspace)
    }
  }

  const activeStrip = homeStrip && startsIn === undefined
    ? (
        <RunningAgentsStrip
          runs={simulatedRuns.runs}
          onStopRun={simulatedRuns.stopRun}
          onApproveRun={simulatedRuns.approveRun}
        />
      )
    : null

  const mainLauncher = shortcuts
    ? startLayout !== 'default'
      ? (
          <StartLauncher
            variant={startLayout}
            apps={launcherApps}
            workspaces={launcherWorkspaces}
            shortcuts={shortcuts}
            onSelectApp={(app) => {
              const output = outputs.find((each) => appPinKey(each) === app.id)
              if (output) void navigate(outputPage(output))
            }}
            onSelectWorkspace={(workspace) => {
              void navigate({ to: '/workspace/$workspaceId', params: { workspaceId: workspace.id } })
            }}
            onSeeAllApps={() => void navigate({ to: '/library', state: { resetLibrarySearch: Date.now() } })}
            onSeeAllWorkspaces={() => void navigate({ to: '/workspaces' })}
          />
        )
      : <StartShortcuts {...shortcuts} />
    : null

  const belowComposer = (activeStrip || (shortcuts && startLayout !== 'default'))
    ? (
        <div className="flex w-full flex-col items-center gap-5">
          {activeStrip}
          {mainLauncher}
        </div>
      )
    : undefined

  return (
    <NewChatPane
      // In a workspace, under it, as its chats are; otherwise a newer release of the deployment,
      // said to its admins where main's home page said it.
      header={chosen ? chatHeader : <UpdateNotice onOpen={() => navigate({ to: '/settings', search: { section: 'admin-updates' } })} />}
      sendingHeader={chatHeader}
      headerEnd={chosen && <ChatLibraryPicker workspaceId={chosen.id} />}
      greeting={greeting(user.name, about)}
      workspaceHero={chosen && {
        id: chosen.id,
        title: workspaceTitle(chosen),
        label: workspaceLabel(chosen.title),
        look: looks[chosen.id],
      }}
      format={format && { noun: format.noun, icon: format.icon, onRemove: () => navigate({ to: '/', search: (previous: NewChatSearch) => ({ ...previous, format: undefined }), replace: true }) }}
      shortcuts={shortcuts}
      belowComposer={belowComposer}
      initialText={draft}
      draftKey={newChatDraftKey(user.id)}
      startIn={startIn}
      storageBytes={startable.find(({ id }) => id === startIn)?.storageBytes}
      listCommands={listCommands}
      ensureWorkspace={ensureWorkspace}
      madeWorkspaceId={made}
      start={(text, files, modelId, command, formats, connections, focus, mode) =>
        startConversation(() => (startIn === undefined ? api.newWorkspace() : api.openWorkspace(startIn)), text, files, modelId, command, formats, connections, focus, mode)}
      // From a workspace, in its place, so that going back goes to where it was started from
      // rather than to an empty chat.
      onStarted={({ workspaceId, chatId }) => {
        // What is beside the page is its workspace's: a chat made in another, as one whose message
        // was still going when the page was turned to this workspace, opens without it.
        const beside = workspaceId === startsIn ? open : undefined
        if (beside) rememberShown(preferences, workspaceId, chatId, beside)
        return navigate({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId, chatId }, search: { open: beside }, state: { chatTitle: NEW_CHAT_TITLE }, replace: startsIn !== undefined })
      }}
    />
  )
}
