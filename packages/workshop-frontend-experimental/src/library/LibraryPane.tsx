import { useEffect, useRef, useState } from 'react'
import { useNavigate, useRouter } from '@tanstack/react-router'
import type { BlueprintOutput, OutputSummary } from '@gadgets/workshop-shared/api'
import { itemPage, outputPage } from '@/aside/asideItems'
import { automationList, type ListedAutomation } from '@/automations/automationList'
import { AUTOMATION_DRAFT } from '@/automations/startDrafts'
import { useAllAutomations } from '@/automations/useAllAutomations'
import type { AutomationRowProps } from '@/blocks/AutomationRow'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { matchesSearch, useListView } from '@gadgets/ui'
import { appPinKey } from '@/prefs/pinKeys'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useOwnAvatar } from '@/settings/useOwnAvatar'
import { setShortcutStarred } from '@/workspaces/shortcutOrder'
import { useWorkspaceLooks } from '@/workspaces/useWorkspaceLooks'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { workspaceTitle } from '@/workspaces/workspaceList'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import { gadgetAsks } from '@/workspaces/WorkspaceSummaries'
import { useWorkspaceSummaries } from '@/workspaces/WorkspaceSummariesContext'
import { withEdits } from './libraryEdits'
import { libraryList, outputKey, outputTitle } from './libraryList'
import { keepStars, withStar } from './libraryStars'
import { AUTOMATIONS_TAB, LibraryView } from './LibraryView'
import { useLibrarySnapshot } from './OutputsFeedContext'
import { useSidebarPinning } from './pinnedApps'
import { useLibraryActions } from './useLibraryActions'
import { startableFormats, useOutputFormats } from './useOutputFormats'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export type LibraryPaneProps = {
  /** The tab that is showing; falls back to the first available tab when omitted. */
  tab?: string
  /** Optional initial global search query (for redirected `/automations?q=...` links). */
  query?: string
  /** Changes on route navigations so an explicit navigation without `?q=` clears local search. */
  resetKey?: string
  onTabChange: (tab: string) => void
  onOpenOutput: (output: OutputSummary, searchQuery?: string) => void
  /** An output's page, for its row to link to so that it can be opened in another tab. */
  outputHref?: (output: OutputSummary) => string
  /** Goes to the workspace an output is in, which its card links to. */
  onOpenWorkspace: (output: OutputSummary) => void
  /** That workspace's page, so that it can be opened in another tab. */
  workspaceHref?: (output: OutputSummary) => string
  /** Starts a chat that makes something new: as `format`, when one of those offered was chosen. */
  onNew: (format?: BlueprintOutput) => void
  /** Goes to the templates there are to start something from. */
  onExplore: () => void
  /** Goes to an output's settings, from its more menu, for whoever builds in its workspace. */
  onOpenSettings?: (output: OutputSummary) => void
}

/**
 * The Library page (`LibraryView`) over what it shows: everything made and run in the user's
 * workspaces and those shared with them (apps, outputs, and automations), the formats the
 * deployment offers, per-tab filters/orders, and page-wide search.
 */
export const LibraryPane = ({ tab, query, resetKey, onTabChange, onOpenOutput, outputHref, onOpenWorkspace, workspaceHref, onNew, onExplore, onOpenSettings }: LibraryPaneProps) => {
  const { library: read, catchingUp } = useLibrarySnapshot()
  const { state: automationsState, setEnabled, remove: removeAutomation } = useAllAutomations()
  const workspaces = useWorkspaces()
  const preferences = usePreferences()
  const { starredOutputs } = usePreferencesSnapshot()
  const stars = starredOutputs.map(outputKey)
  const connection = useConnectionNotice()
  const offers = useOutputFormats()
  const navigate = useNavigate()
  const router = useRouter()
  const [automationProblems, setAutomationProblems] = useState<Record<string, string>>({})
  useDocumentTitle('Library')

  const summaries = useWorkspaceSummaries()
  const { edits, actionsOf, problem, dialogs } = useLibraryActions({
    read: read.status === 'ready' ? read.outputs : [],
    outputHref,
    onOpenSettings,
    onDeleted: (output) => {
      const key = outputKey(output)
      const current = preferences.getSnapshot().starredOutputs.map(outputKey)
      if (current.includes(key)) keepStars(preferences, withStar(current, key, false))
    },
  })
  const library = read.status === 'ready' ? { ...read, outputs: withEdits(read.outputs, edits) } : read
  const all = library.status === 'ready' ? library.outputs : []
  const looks = useWorkspaceLooks()
  const { user } = useApi()
  const avatarUrl = useOwnAvatar()
  const listedWorkspaces = workspaces.status === 'ready' ? workspaces.workspaces : []
  const workspaceById = new Map(listedWorkspaces.map((ws) => [ws.id, ws]))
  const titleOfWorkspace = (workspaceId: string) => {
    const ws = workspaceById.get(workspaceId)
    return ws ? workspaceTitle(ws) : 'Untitled workspace'
  }
  const outputsByKey = new Map(all.map((output) => [outputKey(output), output]))

  // Outputs list view (per-tab filters, order, view mode, and shared search query).
  const list = useListView('library', { ...libraryList(all, offers.map(({ output }) => output), looks), startsSearchedFor: query })

  // Automations list view (shares the top search query with Apps and Outputs).
  const listedAutomations: ListedAutomation[] = automationsState.automations.map((automation) => {
    const output = outputsByKey.get(outputKey({ workspaceId: automation.workspaceId, workpieceId: automation.hook.gadgetId }))
    return {
      ...automation,
      workspaceTitle: titleOfWorkspace(automation.workspaceId),
      gadgetTitle: output && outputTitle(output),
    }
  })
  const automationsSpec = automationList(listedAutomations, looks)
  const automationsList = useListView('automations', { ...automationsSpec, startsSearchedFor: query })

  const searchValue = list.controls.search.value
  const setListSearch = list.controls.search.onChange
  const setAutomationsSearch = automationsList.controls.search.onChange
  const setSharedSearch = (next: string) => {
    setListSearch(next)
    setAutomationsSearch(next)
  }
  const lastReset = useRef(`${resetKey ?? ''}:${query ?? ''}`)
  useEffect(() => {
    const token = `${resetKey ?? ''}:${query ?? ''}`
    if (lastReset.current !== token) {
      lastReset.current = token
      setListSearch(query ?? '')
      setAutomationsSearch(query ?? '')
    }
  }, [resetKey, query, setListSearch, setAutomationsSearch])

  const changeAutomation = (automation: ListedAutomation, enabled: boolean) => {
    if (connection?.blocked()) return
    setAutomationProblems(({ [automation.key]: _, ...rest }) => rest)
    return setEnabled(automation, enabled).catch((error: unknown) => {
      setAutomationProblems((current) => ({ ...current, [automation.key]: `Couldn’t turn it ${enabled ? 'on' : 'off'}: ${messageOf(error)}` }))
    })
  }
  const removeOneAutomation = async (automation: ListedAutomation) => {
    if (connection?.blocked()) return
    await removeAutomation(automation)
  }

  const automationRowOf = (automation: ListedAutomation): AutomationRowProps => {
    const { hook, workspaceId } = automation
    const canChange = workspaceById.get(workspaceId)?.role !== 'use'
    const output = outputsByKey.get(outputKey({ workspaceId, workpieceId: hook.gadgetId }))
    const gadgetPage = output ? outputPage(output) : itemPage(workspaceId, { kind: 'output', workpieceId: hook.gadgetId }, true)
    const wsPage = { to: '/workspace/$workspaceId', params: { workspaceId }, search: { tab: 'automations' } } as const
    const activeSearch = searchValue.trim()
    const gadgetState = {
      fromLibrary: true,
      fromLibraryTab: AUTOMATIONS_TAB,
      ...(activeSearch ? { fromLibraryQuery: activeSearch } : {}),
    }
    return {
      title: hook.description.title,
      description: hook.description.description || undefined,
      resource: hook.resourceTitle ? { title: hook.resourceTitle, url: hook.resourceUrl } : undefined,
      gadget: {
        title: output ? outputTitle(output) : 'its gadget',
        href: router.buildLocation(gadgetPage).href,
        onOpen: () => void navigate({ ...gadgetPage, state: gadgetState }),
      },
      workspace: {
        title: automation.workspaceTitle,
        icon: <WorkspaceIcon label={workspaceLabel(automation.workspaceTitle)} {...looks[workspaceId]} small />,
        href: router.buildLocation(wsPage).href,
        onOpen: () => void navigate(wsPage),
      },
      enabled: hook.enabled,
      onEnabledChange: canChange ? (enabled: boolean) => changeAutomation(automation, enabled) : undefined,
      onDelete: canChange ? () => removeOneAutomation(automation) : undefined,
      problem: automationProblems[automation.key],
    }
  }

  const automationGroups = automationsList.arrange(automationsList.narrow(listedAutomations)).map(({ key, label, entries }) => ({
    key,
    label,
    rows: entries.map(({ value }) => ({ key: value.key, row: automationRowOf(value) })),
  }))

  // Pure search match count for the Automations tab badge while viewing another tab.
  const searching = searchValue.trim() !== ''
  const automationSearchMatchCount = searching
    ? listedAutomations.filter((item) => matchesSearch(automationsSpec.searchText(item), searchValue)).length
    : 0

  const setStarred = (output: OutputSummary, starred: boolean) => {
    if (!connection?.blocked()) setShortcutStarred(preferences, appPinKey(output), starred, undefined, undefined, { dismiss: !starred })
  }
  const sidebarOf = useSidebarPinning()
  const startDraft = (prompt: string) => void navigate({ to: '/', state: { draft: prompt } })

  return (
    <>
      <LibraryView
        tab={tab}
        onTabChange={onTabChange}
        library={library}
        catchingUp={catchingUp}
        list={list}
        formats={startableFormats(offers)}
        stars={stars}
        onStarredChange={setStarred}
        onOpenOutput={(output) => onOpenOutput(output, searchValue.trim() || undefined)}
        outputHref={outputHref}
        onOpenWorkspace={onOpenWorkspace}
        workspaceHref={workspaceHref}
        onNew={onNew}
        onExplore={onExplore}
        looks={looks}
        me={{ name: user.name, avatarUrl }}
        actionsOf={actionsOf}
        waitingOf={(output) => gadgetAsks(summaries, output.workspaceId, output.workpieceId)}
        sidebarOf={sidebarOf}
        problem={problem}
        searchValue={searchValue}
        onSearchChange={setSharedSearch}
        automations={{
          status: automationsState.status,
          ...(automationsState.status === 'failed' ? { error: { message: automationsState.message, retry: automationsState.retry } } : {}),
          total: listedAutomations.length,
          groups: automationGroups,
          searchMatchCount: automationSearchMatchCount,
          controls: automationsList.controls,
          onShowAll: () => {
            automationsList.showAll()
            setListSearch('')
          },
          onTry: startDraft,
          onAdd: () => startDraft(AUTOMATION_DRAFT),
        }}
      />
      {dialogs}
    </>
  )
}
