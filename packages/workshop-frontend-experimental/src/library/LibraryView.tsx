import { useEffect } from 'react'
import { DiscoverCircleIcon, LibrariesIcon, PlusSignIcon } from '@/components/icons'
import type { BlueprintOutput, OutputSummary } from '@gadgets/workshop-shared/api'
import { AutomationRow, type AutomationRowProps } from '@/blocks/AutomationRow'
import { AutomationsEmpty } from '@/blocks/AutomationsEmpty'
import { LibraryCard } from '@/blocks/LibraryCard'
import type { LibraryMoreActions } from '@/blocks/LibraryMoreMenu'
import { LibraryRow } from '@/blocks/LibraryRow'
import { appPinSource } from '@/blocks/pinDrag'
import type { SidebarPinning } from '@/blocks/SidebarPinning'
import {
  Button, EmptyState, HeaderBubble, type ListControls, ListGroup, ListToolbar, type ListView,
  NoMatches, PageLayout, SearchField, Tabs, type TabsTab, formatActivity, groupByTime, matchesSearch, useNarrowScreen,
} from '@gadgets/ui'
import { CardGrid } from '@/components/CardGrid'
import { ViewModeToggle } from '@/components/ViewModeToggle'
import { resultKeys } from '@/hooks/resultKeys'
import { GroupedList } from '@/components/GroupedList'
import { AUTOMATION_EXAMPLES } from '@/automations/startDrafts'
import type { WorkspaceLooksById } from '@/workspaces/useWorkspaceLooks'
import { APP, outputDetail, outputKey, outputSearchText, outputTitle, outputWorkspace, type LibraryOrder } from './libraryList'
import { needingYou } from './libraryRecent'
import { NewOutputItems, NewOutputMenu } from './NewOutputMenu'
import type { LibraryState } from './OutputsFeed'

/** The three Library tabs: custom Apps, formatted Outputs, and Automations. */
export const APPS_TAB = 'apps'
export const OUTPUTS_TAB = 'outputs'
export const AUTOMATIONS_TAB = 'automations'

const TYPE = 'type:'

const typeOf = (output: OutputSummary) => (output.output ?? APP).id
const isApp = (output: OutputSummary) => output.output === undefined

/** The Automations tab (and global search section) inside Library. */
export type LibraryAutomationsSection = {
  status: 'loading' | 'ready' | 'failed'
  /** Set when subscribing to automations failed before any snapshot arrived. */
  error?: { message: string; retry: () => void }
  /** Total automations before search/filters. */
  total: number
  /** Groups for the Automations tab, after Automations' filters and order. */
  groups: { key: string; label: string; rows: Array<{ key: string; row: AutomationRowProps }> }[]
  /** Rows matching the global Library search query (ignoring tab-local filters). */
  searchRows: Array<{ key: string; row: AutomationRowProps }>
  /** Controls for the Automations tab. */
  controls: Pick<ListControls, 'order' | 'filter'>
  onShowAll: () => void
  onTry: (prompt: string) => void
  onAdd: () => void
}

export type LibraryViewProps = {
  /** The tab that is showing (`apps`, `outputs`, or `automations`). */
  tab?: string
  onTabChange: (tab: string) => void
  library: LibraryState
  /** Whether the outputs index is still backfilling older workspaces. */
  catchingUp?: boolean
  /** How outputs are listed: the order, filters, and view mode. */
  list: ListView<OutputSummary, LibraryOrder>
  /** The formats something new can be started as by asking for one. */
  formats: BlueprintOutput[]
  /** The keys of the starred outputs, in their order. */
  stars: string[]
  /** Adds or removes an output on the start page. */
  onStarredChange: (output: OutputSummary, starred: boolean) => void
  onOpenOutput: (output: OutputSummary) => void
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
  /** How each workspace is drawn, by its id, for a card to show the one it is in. */
  looks?: WorkspaceLooksById
  /** The user, whose picture a card of their own has, as one shared with them has its owner's. */
  me?: { name: string; avatarUrl?: string }
  /**
   * What else can be done to an output from its more menu, besides opening it, which is only what
   * the viewer may: renaming it, sharing it, its settings and deleting it.
   */
  actionsOf?: (output: OutputSummary) => LibraryMoreActions | undefined
  /** How many things an output asks that wait on the user, which its row and card say. */
  waitingOf?: (output: OutputSummary) => number
  /** Whether an output is pinned to the sidebar, which its row and card mark, and the way to pin or unpin it there from its menu. */
  sidebarOf?: (output: OutputSummary) => SidebarPinning
  /** Why the last thing asked for from a more menu was not done. */
  problem?: string
  /** Cross-workspace automations, shown in the Automations tab and in global search results. */
  automations?: LibraryAutomationsSection
  /** Global search query across all Library tabs. */
  searchValue?: string
  onSearchChange?: (query: string) => void
}

/**
 * The Library page: everything the user's workspaces build and run, split into three clear tabs —
 * Apps (custom gadgets), Outputs (formatted docs, sheets, slides, …), and Automations —
 * under a page-wide search bar and New menu. When search is empty, each tab has its own labeled
 * Filter, Sort, and View controls; typing into Search shows grouped matches across every tab.
 */
export const LibraryView = ({
  tab, onTabChange, library, catchingUp, list, formats, stars, onStarredChange, onOpenOutput, outputHref, onOpenWorkspace, workspaceHref, onNew, onExplore, looks, me,
  actionsOf, waitingOf, sidebarOf, problem, automations, searchValue, onSearchChange,
}: LibraryViewProps) => {
  const narrow = useNarrowScreen()
  const all = library.status === 'ready' ? library.outputs : []
  const apps = all.filter(isApp)
  const formattedOutputs = all.filter((output) => !isApp(output))
  const starredKeys = new Set(stars)
  const waitingCount = (output: OutputSummary) => waitingOf?.(output) ?? 0

  // Ordered output types (Apps first, then declared formats) for global search grouping.
  const orderedTypes: BlueprintOutput[] = []
  const seenTypes = new Set<string>()
  for (const type of [APP, ...formats, ...all.map((output) => output.output ?? APP)]) {
    if (!seenTypes.has(type.id)) {
      seenTypes.add(type.id)
      orderedTypes.push(type)
    }
  }
  const appsWaiting = apps.reduce((sum, output) => sum + waitingCount(output), 0)
  const outputsWaiting = formattedOutputs.reduce((sum, output) => sum + waitingCount(output), 0)

  // Fixed, non-overflowing tabs: Apps, Outputs, Automations (carrying per-tab approval counts).
  const tabs: TabsTab<string>[] = [
    {
      value: APPS_TAB,
      label: 'Apps',
      ...(appsWaiting > 0 ? { count: { value: appsWaiting, label: 'waiting on you', dot: true } } : {}),
    },
    {
      value: OUTPUTS_TAB,
      label: 'Outputs',
      ...(outputsWaiting > 0 ? { count: { value: outputsWaiting, label: 'waiting on you', dot: true } } : {}),
    },
    ...(automations ? [{ value: AUTOMATIONS_TAB, label: 'Automations' }] : []),
  ]

  // Recognize the fixed tabs first so a custom format named `automations` cannot
  // hijack navigation; only map unrecognized legacy format IDs (`?tab=document`, `?tab=app`, …).
  const current = tab && tabs.some(({ value }) => value === tab)
    ? tab
    : tab === APP.id
      ? APPS_TAB
      : tab && orderedTypes.some(({ id }) => id !== APP.id && id === tab)
        ? OUTPUTS_TAB
        : APPS_TAB

  const isAppsTab = current === APPS_TAB
  const isOutputsTab = current === OUTPUTS_TAB
  const isAutomationsTab = current === AUTOMATIONS_TAB && automations !== undefined
  const isArtifactTab = isAppsTab || isOutputsTab

  const activeSearchValue = searchValue ?? list.controls.search.value
  const activeSearchChange = onSearchChange ?? list.controls.search.onChange
  const searching = activeSearchValue.trim() !== ''

  // Strip Outputs-only `type:*` filters when leaving the Outputs tab — both via tab clicks and via
  // external URL navigation (e.g. clicking Library in the sidebar) — so Apps never starts hidden.
  const { filter, order } = list.controls
  const hasStaleTypeFilter = !isOutputsTab && filter.value.some((id) => id.startsWith(TYPE))
  const setFilter = filter.onChange
  useEffect(() => {
    if (hasStaleTypeFilter) setFilter(filter.value.filter((id) => !id.startsWith(TYPE)))
  }, [hasStaleTypeFilter, filter.value, setFilter])
  const handleTabChange = (next: string) => {
    if (next !== OUTPUTS_TAB && filter.value.some((id) => id.startsWith(TYPE))) {
      setFilter(filter.value.filter((id) => !id.startsWith(TYPE)))
    }
    onTabChange(next)
  }

  // Apps tab omits Type from Filter and Sort; Outputs tab keeps non-App Types when 2+ formats exist.
  const nonAppTypeOptions = filter.options.filter(({ facet, id }) => facet === 'type' && id !== `${TYPE}${APP.id}`)
  const hasMultipleOutputTypes = nonAppTypeOptions.length > 1
  const nonTypeFilterOptions = filter.options.filter(({ facet }) => facet !== 'type')
  const tabFilterOptions = isOutputsTab && hasMultipleOutputTypes
    ? [...nonAppTypeOptions, ...nonTypeFilterOptions]
    : nonTypeFilterOptions
  const tabFilterValue = filter.value.filter((id) => tabFilterOptions.some((option) => option.id === id))
  const toolbarFilter = { ...filter, options: tabFilterOptions, value: tabFilterValue, onChange: filter.onChange }

  const nonTypeOrders = order.options.filter(({ id }) => id !== 'type')
  const allowTypeOrder = isOutputsTab && hasMultipleOutputTypes
  const toolbarOrder = allowTypeOrder
    ? order
    : {
        ...order,
        options: nonTypeOrders,
        value: order.value === 'type' ? (nonTypeOrders[0]?.id ?? order.value) : order.value,
      }

  // Active artifact tab's items, narrowed by its filters (global search is handled separately below).
  const inTab = isAppsTab ? apps : formattedOutputs
  const shown = list.narrow(inTab)
  const timeOf = (output: OutputSummary) => formatActivity(list.order.at(output))
  const entriesOf = (outputs: readonly OutputSummary[]) => outputs.map((output) => ({ value: output, time: timeOf(output) }))
  const needsYou = needingYou(shown, waitingCount)
  const waitingKeys = new Set(needsYou.map(outputKey))
  const rest = shown.filter((output) => !waitingKeys.has(outputKey(output)))
  const arranged = !allowTypeOrder && list.order.id === 'type'
    ? groupByTime(
        rest.toSorted((a, b) => b.lastActive.getTime() - a.lastActive.getTime()).map((value) => ({ value, at: value.lastActive })),
        new Date(),
        list.mode === 'cards' ? 4 : 1,
      )
    : list.arrange(rest)
  const dateGrouped = toolbarOrder.value === 'active' || toolbarOrder.value === 'created'
  // Tile groups and list groups already have rounded backdrops to separate date buckets;
  // larger preview cards sit directly on the canvas so date labels stay visible over them.
  const hideDateLabels = dateGrouped && (list.mode === 'list' || isAppsTab)
  const groups = [
    ...(needsYou.length > 0 ? [{ key: 'waiting', label: 'Needs you', labelHidden: false, entries: entriesOf(needsYou) }] : []),
    ...arranged.map(({ key, label, entries }) => ({
      key: `${toolbarOrder.value}:${key}`,
      label,
      labelHidden: hideDateLabels,
      entries: entries.map(({ value, time }) => ({ value, time: time ?? timeOf(value) })),
    })),
  ]

  // Global search results across every Library tab (Apps, formatted Outputs grouped by format, Automations).
  const matchedOutputs = searching
    ? all.filter((output) => matchesSearch(outputSearchText(output), activeSearchValue))
    : []
  const searchOutputGroups = searching
    ? orderedTypes
        .map((type) => {
          const ofType = matchedOutputs
            .filter((output) => typeOf(output) === type.id)
            .toSorted((a, b) => b.lastActive.getTime() - a.lastActive.getTime())
          return {
            key: `search:${type.id}`,
            label: type.plural,
            entries: ofType.map((value) => ({ value, time: formatActivity(value.lastActive) })),
          }
        })
        .filter(({ entries }) => entries.length > 0)
    : []
  const searchAutomationRows = searching ? (automations?.searchRows ?? []) : []
  const totalSearchMatches = matchedOutputs.length + searchAutomationRows.length

  // Shared props for output rows and cards.
  const propsOf = (output: OutputSummary) => ({
    title: outputTitle(output),
    icon: output.output?.icon,
    starred: starredKeys.has(outputKey(output)),
    onStarredChange: (on: boolean) => onStarredChange(output, on),
    href: outputHref?.(output),
    onSelect: () => onOpenOutput(output),
    more: actionsOf?.(output),
    waiting: waitingOf?.(output),
    sidebar: sidebarOf?.(output),
    pin: appPinSource({ workspaceId: output.workspaceId, workpieceId: output.workpieceId, title: outputTitle(output), icon: output.output?.icon }),
  })

  // Empty checks per tab and across the whole library.
  const totalEverything = all.length + (automations?.total ?? 0)
  const allFeedsReady = library.status === 'ready' && !catchingUp && (!automations || automations.status === 'ready')
  const searchLoading = library.status === 'loading' || Boolean(catchingUp) || automations?.status === 'loading'
  const searchIncomplete = library.status === 'failed' || automations?.status === 'failed'
  const allLibraryEmpty = allFeedsReady && totalEverything === 0
  const artifactTabEmpty = isArtifactTab && library.status === 'ready' && !catchingUp && inTab.length === 0
  const automationsEmpty = isAutomationsTab && automations.status === 'ready' && automations.total === 0
  const activeTabEmpty = artifactTabEmpty || automationsEmpty

  // Active tab's toolbar (on desktop, the grid/list view toggle sits inline with Row 1's Search bar).
  const searchControl = narrow ? { value: activeSearchValue, onChange: activeSearchChange } : undefined
  const showViewToggle = searching ? matchedOutputs.length > 0 : isArtifactTab && !artifactTabEmpty
  const viewToggle = showViewToggle && <ViewModeToggle value={list.controls.view.value} onChange={list.controls.view.onChange} />
  const toolbar = searching
    ? (
        <ListToolbar
          noun="the library"
          search={searchControl}
          view={narrow && matchedOutputs.length > 0 ? list.controls.view : undefined}
          at={narrow ? 'bottom' : 'top'}
          inline={!narrow}
          labeled={!narrow}
        />
      )
    : isAutomationsTab
      ? (
          <ListToolbar
            noun="automations"
            search={searchControl}
            order={automationsEmpty ? undefined : automations.controls.order}
            filter={automationsEmpty ? undefined : automations.controls.filter}
            at={narrow ? 'bottom' : 'top'}
            inline={!narrow}
            labeled={!narrow}
          />
        )
      : (
          <ListToolbar
            noun={isOutputsTab ? 'outputs' : 'apps'}
            search={searchControl}
            view={narrow && !artifactTabEmpty ? list.controls.view : undefined}
            order={artifactTabEmpty ? undefined : toolbarOrder}
            filter={artifactTabEmpty ? undefined : toolbarFilter}
            at={narrow ? 'bottom' : 'top'}
            inline={!narrow}
            labeled={!narrow}
          />
        )

  const newItems = (
    <NewOutputItems
      formats={formats}
      onNew={onNew}
      onNewAutomation={automations?.onAdd}
      onExplore={onExplore}
    />
  )
  const startNew = (
    <NewOutputMenu
      formats={formats}
      onNew={onNew}
      onNewAutomation={automations?.onAdd}
      onExplore={onExplore}
      narrow={narrow}
    />
  )

  const note = 'flex flex-wrap items-center justify-center gap-x-3 px-4 text-center text-base text-kumo-subtle'
  const shownAutomations = automations ? automations.groups.reduce((sum, { rows }) => sum + rows.length, 0) : 0
  const showDesktopSearchRow = !narrow && !allLibraryEmpty
  const showDesktopToolbar = !narrow && !activeTabEmpty

  const renderCard = (value: OutputSummary, time: string, variant: 'tile' | 'card') => (
    <LibraryCard
      {...propsOf(value)}
      variant={variant}
      kind={(value.output ?? APP).noun}
      workspace={{ ...outputWorkspace(value, looks), href: workspaceHref?.(value), onSelect: () => onOpenWorkspace(value) }}
      owner={value.owner ?? (me && { ...me, you: true })}
      time={time}
    />
  )

  const renderOutputGroups = (
    outputGroups: Array<{ key: string; label: string; labelHidden?: boolean; entries: Array<{ value: OutputSummary; time: string }> }>,
    renderKey: string,
    cardStyle: 'tiles' | 'cards' | 'by-kind',
  ) => {
    const showListHeadings = outputGroups.some((group) => !group.labelHidden)
    const toGridGroups = (subset: typeof outputGroups, variant: 'tile' | 'card') =>
      subset.map(({ key, label, labelHidden, entries }) => ({
        key,
        label,
        labelHidden,
        cards: entries.map(({ value, time }) => ({ key: outputKey(value), content: renderCard(value, time, variant) })),
      }))
    return (
      <div key={renderKey}>
        {list.mode === 'list'
          ? showListHeadings
            ? (
                <div className="flex flex-col gap-6">
                  {outputGroups.map(({ key, label, labelHidden, entries }) => (
                    <section key={key} className="flex flex-col gap-2">
                      {!labelHidden && <h2 className="px-4 text-sm font-normal text-kumo-subtle">{label}</h2>}
                      <ListGroup label={label}>
                        {entries.map(({ value, time }) => (
                          <LibraryRow key={outputKey(value)} {...propsOf(value)} detail={outputDetail(value)} time={time} />
                        ))}
                      </ListGroup>
                    </section>
                  ))}
                </div>
              )
            : (
                <GroupedList
                  groups={outputGroups.map(({ key, label, entries }) => ({
                    key,
                    label,
                    rows: entries.map(({ value, time }) => ({ key: outputKey(value), content: <LibraryRow {...propsOf(value)} detail={outputDetail(value)} time={time} /> })),
                  }))}
                />
              )
          : cardStyle === 'by-kind'
            ? (
                <div className="flex flex-col gap-5">
                  {outputGroups.some(({ key }) => key === `search:${APP.id}`) && (
                    <CardGrid tiles groups={toGridGroups(outputGroups.filter(({ key }) => key === `search:${APP.id}`), 'tile')} />
                  )}
                  {outputGroups.some(({ key }) => key !== `search:${APP.id}`) && (
                    <CardGrid large groups={toGridGroups(outputGroups.filter(({ key }) => key !== `search:${APP.id}`), 'card')} />
                  )}
                </div>
              )
            : cardStyle === 'tiles'
              ? <CardGrid tiles groups={toGridGroups(outputGroups, 'tile')} />
              : <CardGrid large groups={toGridGroups(outputGroups, 'card')} />}
      </div>
    )
  }

  return (
    <PageLayout
      fill={activeTabEmpty && !searching}
      footer={narrow && !allLibraryEmpty ? toolbar : undefined}
      header={(
        <>
          <HeaderBubble>
            <h1 className="flex h-(--control-size) items-center gap-2 rounded-full bg-kumo-base pr-(--control-pad) pl-(--control-pad-icon) text-(length:--control-text) font-medium text-kumo-default ring-1 ring-kumo-line [&>svg]:size-[1.125em]">
              <LibrariesIcon aria-hidden="true" />
              Library
            </h1>
          </HeaderBubble>
          {/* Apart as a breadcrumb's bubbles are: the header has no gap of its own between them. */}
          <div className="ms-auto flex items-center gap-1.5">
            <HeaderBubble origin="end">
              <Button variant="ghost" icon={DiscoverCircleIcon} onClick={onExplore} className="prism-button">Explore</Button>
            </HeaderBubble>
            {(narrow || allLibraryEmpty) && <HeaderBubble origin="end">{startNew}</HeaderBubble>}
          </div>
        </>
      )}
    >
      <div onKeyDown={resultKeys} className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-2.5 pt-2 pb-8">
        {showDesktopSearchRow && (
          <div className="flex items-center gap-2">
            <SearchField
              value={activeSearchValue}
              onValueChange={activeSearchChange}
              label="Search the library"
              expanded
              autoFocus
              className="flex-1"
            />
            {viewToggle}
            {startNew}
          </div>
        )}

        {searching ? (
          <div className="flex flex-1 flex-col gap-4">
            <div className="flex min-h-(--control-size) items-center justify-between gap-2">
              <p role="status" className="px-3 text-sm text-kumo-subtle">
                {totalSearchMatches > 0
                  ? `${totalSearchMatches} ${totalSearchMatches === 1 ? 'result' : 'results'} across Library${searchLoading ? ' · Loading more…' : searchIncomplete ? ' · Results incomplete' : ''}`
                  : searchLoading
                    ? 'Searching Library…'
                    : searchIncomplete
                      ? 'Search results incomplete'
                      : 'No matches across Library'}
              </p>
            </div>
            <div className="flex flex-1 flex-col gap-5">
              {problem && <p role="alert" className="px-4 text-center text-base text-kumo-subtle">{problem}</p>}
              {library.status === 'failed' && (
                <p className={note}>
                  Couldn’t load apps and outputs: {library.message}
                  <Button variant="ghost" onClick={library.retry}>Try again</Button>
                </p>
              )}
              {automations?.status === 'failed' && automations.error && (
                <p className={note}>
                  Couldn’t load automations: {automations.error.message}
                  <Button variant="ghost" onClick={automations.error.retry}>Try again</Button>
                </p>
              )}
              {totalSearchMatches === 0 && searchLoading && (
                <p role="status" className="appears-late px-4 text-center text-base text-kumo-subtle">Searching the library…</p>
              )}
              {totalSearchMatches === 0 && !searchLoading && !searchIncomplete && (
                <NoMatches noun="the library" onShowAll={() => activeSearchChange('')} />
              )}
              {searchOutputGroups.length > 0 && renderOutputGroups(searchOutputGroups, `search:${list.mode}`, 'by-kind')}
              {searchAutomationRows.length > 0 && (
                <section className="flex flex-col gap-2">
                  <h2 className="px-4 text-sm font-normal text-kumo-subtle">Automations</h2>
                  <ListGroup label="Automations">
                    {searchAutomationRows.map(({ key: rowKey, row }) => <AutomationRow key={rowKey} {...row} />)}
                  </ListGroup>
                </section>
              )}
            </div>
          </div>
        ) : (
          <Tabs
            value={current}
            onValueChange={handleTabChange}
            tabs={tabs}
            aria-label="Library"
            scrolls
            align="start"
            end={showDesktopToolbar ? toolbar : undefined}
            className="flex-1 gap-4"
          >
            <Tabs.Panel value={current} className="flex flex-1 flex-col gap-5">
              {problem && <p role="alert" className="px-4 text-center text-base text-kumo-subtle">{problem}</p>}

              {isAutomationsTab && (
                <>
                  {automations.status === 'loading' && automations.total === 0 && (
                    <p role="status" className="appears-late px-4 text-center text-base text-kumo-subtle">Loading automations…</p>
                  )}
                  {automations.status === 'failed' && automations.error && (
                    <p className={note}>
                      Couldn’t load automations: {automations.error.message}
                      <Button variant="ghost" onClick={automations.error.retry}>Try again</Button>
                    </p>
                  )}
                  {automationsEmpty && (
                    <div className="flex flex-1 flex-col justify-center">
                      <AutomationsEmpty examples={AUTOMATION_EXAMPLES} onTry={automations.onTry} onAdd={automations.onAdd} />
                    </div>
                  )}
                  {automations.total > 0 && shownAutomations === 0 && (
                    <NoMatches noun="automations" onShowAll={automations.onShowAll} />
                  )}
                  {shownAutomations > 0 && (
                    <div key={automations.controls.order?.value} className="flex flex-col gap-6">
                      {automations.groups.map(({ key, label, rows }) => (
                        <section key={key} className="flex flex-col gap-2">
                          <h2 className="px-4 text-sm font-normal text-kumo-subtle">{label}</h2>
                          <ListGroup label={label}>
                            {rows.map(({ key: rowKey, row }) => <AutomationRow key={rowKey} {...row} />)}
                          </ListGroup>
                        </section>
                      ))}
                    </div>
                  )}
                </>
              )}

              {isArtifactTab && (
                <>
                  {artifactTabEmpty ? (
                    <div className="flex flex-1 flex-col justify-center">
                      <EmptyState
                        size={allLibraryEmpty ? 'page' : 'section'}
                        tinted={!allLibraryEmpty}
                        icon={LibrariesIcon}
                        title={
                          allLibraryEmpty
                            ? 'Nothing in your library yet'
                            : isOutputsTab
                              ? 'No outputs yet'
                              : 'No apps yet'
                        }
                        description={
                          isOutputsTab && !allLibraryEmpty
                            ? 'Documents, spreadsheets, and presentations your chats create are kept here, to open and share.'
                            : 'The apps, outputs, and automations your chats make are kept here, to open and share. Ask for something in a chat, or start from a blueprint.'
                        }
                        actions={[
                          formats.length > 0 || automations
                            ? { label: 'Make something', icon: PlusSignIcon, variant: 'primary', menu: newItems }
                            : { label: 'Make something', icon: PlusSignIcon, variant: 'primary', onClick: () => onNew() },
                          { label: 'Explore blueprints', icon: DiscoverCircleIcon, onClick: onExplore },
                        ]}
                      />
                    </div>
                  ) : (
                    <>
                      {(library.status === 'loading' || (catchingUp && inTab.length === 0)) && (
                        <p role="status" className="appears-late px-4 text-center text-base text-kumo-subtle">Loading the library…</p>
                      )}
                      {library.status === 'failed' && (
                        <p className={note}>
                          Couldn’t load the library: {library.message}
                          <Button variant="ghost" onClick={library.retry}>Try again</Button>
                        </p>
                      )}
                      {inTab.length > 0 && shown.length === 0 && !hasStaleTypeFilter && <NoMatches onShowAll={list.showAll} />}
                      {groups.length > 0 && renderOutputGroups(groups, `${current}:${list.mode}:${list.order.id}`, isAppsTab ? 'tiles' : 'cards')}
                    </>
                  )}
                </>
              )}
            </Tabs.Panel>
          </Tabs>
        )}
      </div>
    </PageLayout>
  )
}
