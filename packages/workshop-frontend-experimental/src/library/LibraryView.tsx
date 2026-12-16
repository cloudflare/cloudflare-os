import { LibrariesIcon, DiscoverCircleIcon, PlusSignIcon } from '@/components/icons'
import type { BlueprintOutput, OutputSummary } from '@gadgets/workshop-shared/api'
import { LibraryCard, type LibraryCardProps } from '@/blocks/LibraryCard'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import type { LibraryMoreActions } from '@/blocks/LibraryMoreMenu'
import { LibraryRow } from '@/blocks/LibraryRow'
import { appPinSource } from '@/blocks/pinDrag'
import type { SidebarPinning } from '@/blocks/SidebarPinning'
import { Button, EmptyState, HeaderBubble, ListToolbar, type ListView, NoMatches, PageLayout, Tabs, formatActivity, useNarrowScreen } from '@gadgets/ui'
import { CardGrid } from '@/components/CardGrid'
import { resultKeys } from '@/hooks/resultKeys'
import { GroupedList } from '@/components/GroupedList'
import type { WorkspaceLooksById } from '@/workspaces/useWorkspaceLooks'
import { APP, outputDetail, outputKey, outputTitle, outputWorkspace, type LibraryOrder } from './libraryList'
import { needingYou } from './libraryRecent'
import { withStar, withStarOrder } from './libraryStars'
import { NewOutputItems, NewOutputMenu } from './NewOutputMenu'
import type { LibraryState } from './OutputsFeed'

/** The tab of everything. The others are a type's id each. */
export const ALL_TAB = 'all'

const TYPE = 'type:'

const typeOf = (output: OutputSummary) => (output.output ?? APP).id

export type LibraryViewProps = {
  /** The tab that is showing. One there is none of, such as a type nothing is made as, shows everything. */
  tab: string
  onTabChange: (tab: string) => void
  library: LibraryState
  /** How the outputs are listed: the order, the filters and what they are searched for. */
  list: ListView<OutputSummary, LibraryOrder>
  /** The formats something new can be started as by asking for one. */
  formats: BlueprintOutput[]
  /** The keys of the starred outputs, in their order. */
  stars: string[]
  onStarsChange: (stars: string[]) => void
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
  /** Cached WebP preview bytes for an output card; omitted in gallery previews. */
  thumbnailBytesOf?: (output: OutputSummary) => Uint8Array | undefined
  /** Shared viewport observer ref callback per card; omitted in gallery previews. */
  observeCard?: (output: OutputSummary) => (element: HTMLElement | null) => void
}

/** Mounted only while bytes are present so LRU eviction unmounts `useObjectUrl` and frees the Uint8Array. */
const ResolvedLibraryCard = ({ bytes, ...props }: Omit<LibraryCardProps, 'thumbnailUrl'> & { bytes: Uint8Array }) => {
  const thumbnailUrl = useObjectUrl(bytes, 'image/webp')
  return <LibraryCard {...props} thumbnailUrl={thumbnailUrl} />
}

const VisualLibraryCard = ({ bytes, ...props }: Omit<LibraryCardProps, 'thumbnailUrl'> & { bytes?: Uint8Array }) => (
  bytes ? <ResolvedLibraryCard {...props} bytes={bytes} /> : <LibraryCard {...props} />
)

/**
 * The Library page: everything the user's workspaces have made, a tab each for all of it and for
 * each type something has been made as, under the controls a list has. Each has the starred
 * first, which they can drag into an order of their own on All, then what else waits on the user,
 * then the rest in the order chosen, the latest active first until another is. Its header ends in the way to the templates and the way to start something new.
 */
export const LibraryView = ({
  tab, onTabChange, library, list, formats, stars, onStarsChange, onOpenOutput, outputHref, onOpenWorkspace, workspaceHref, onNew, onExplore, looks, me,
  actionsOf, waitingOf, sidebarOf, problem, thumbnailBytesOf, observeCard,
}: LibraryViewProps) => {
  const narrow = useNarrowScreen()
  const all = library.status === 'ready' ? library.outputs : []
  const starredKeys = new Set(stars)
  const waitingCount = (output: OutputSummary) => waitingOf?.(output) ?? 0

  // A tab for each type something has been made as, in the order the filters have the types: one
  // for none would only be empty, and one alone would be all there is over again.
  const { filter } = list.controls
  const made = new Set(all.map(typeOf))
  const typeTabs = filter.options
    .filter(({ facet, id }) => facet === 'type' && made.has(id.slice(TYPE.length)))
    .map(({ id, label }) => ({ value: id.slice(TYPE.length), label }))
  const tabs = [{ value: ALL_TAB, label: 'All' }, ...(typeTabs.length > 1 ? typeTabs : [])]
  const current = tabs.some(({ value }) => value === tab) ? tab : ALL_TAB

  // What the tab has, then what the search and the filters leave of it.
  const inTab = current === ALL_TAB ? all : all.filter((output) => typeOf(output) === current)
  const shown = list.narrow(inTab)
  const timeOf = (output: OutputSummary) => formatActivity(list.order.at(output))
  const entriesOf = (outputs: readonly OutputSummary[]) => outputs.map((output) => ({ value: output, time: timeOf(output) }))
  // The starred come first, in their order, waiting or not, then what else waits on the user, then
  // the rest in the order chosen.
  const starredShown = stars.flatMap((key) => shown.find((output) => outputKey(output) === key) ?? [])
  const unstarred = shown.filter((output) => !starredKeys.has(outputKey(output)))
  const needsYou = needingYou(unstarred, waitingCount)
  const waitingKeys = new Set(needsYou.map(outputKey))
  const rest = unstarred.filter((output) => !waitingKeys.has(outputKey(output)))
  const groups = [
    ...(starredShown.length > 0 ? [{ key: 'starred', label: 'Starred', entries: entriesOf(starredShown) }] : []),
    ...(needsYou.length > 0 ? [{ key: 'waiting', label: 'Needs you', entries: entriesOf(needsYou) }] : []),
    ...list.arrange(rest).map(({ key, label, entries }) => ({
      key: `${list.order.id}:${key}`,
      label,
      entries: entries.map(({ value, time }) => ({ value, time: time ?? timeOf(value) })),
    })),
  ]
  // Only with all of the starred there, on All: putting some of them in order would lose the
  // others' places.
  const reorderStarred = list.narrowed || current !== ALL_TAB || starredShown.length < stars.filter((key) => all.some((output) => outputKey(output) === key)).length
    ? undefined
    : (order: string[]) => onStarsChange(withStarOrder(stars, order))

  // What a row and a card are both given.
  const propsOf = (output: OutputSummary) => ({
    title: outputTitle(output),
    icon: output.output?.icon,
    starred: starredKeys.has(outputKey(output)),
    onStarredChange: (on: boolean) => onStarsChange(withStar(stars, outputKey(output), on)),
    href: outputHref?.(output),
    onSelect: () => onOpenOutput(output),
    more: actionsOf?.(output),
    waiting: waitingOf?.(output),
    sidebar: sidebarOf?.(output),
    pin: appPinSource({ workspaceId: output.workspaceId, workpieceId: output.workpieceId, title: outputTitle(output), icon: output.output?.icon }),
  })

  // Each type has a tab, so the menu has the other filters, Starred among them.
  const others = filter.options.filter(({ facet }) => facet !== 'type')
  const othersOn = filter.value.filter((id) => others.some((option) => option.id === id))
  // Under the list on a narrow screen, in reach of a thumb, and otherwise on the tabs' line, after
  // them, its search a button with the others until it is opened into the room between.
  const toolbar = (
    <ListToolbar
      noun="the library"
      {...list.controls}
      filter={{
        ...filter,
        options: others,
        value: othersOn,
        onChange: filter.onChange,
      }}
      at={narrow ? 'bottom' : 'top'}
      inline={!narrow}
      // Searched as soon as the page is there, but on a narrow screen, where that would bring up the keyboard.
      searchAutoFocus={!narrow}
    />
  )

  const newItems = <NewOutputItems formats={formats} onNew={onNew} onExplore={onExplore} />
  const startNew = <NewOutputMenu formats={formats} onNew={onNew} onExplore={onExplore} narrow={narrow} />

  const note = 'flex flex-wrap items-center justify-center gap-x-3 px-4 text-center text-base text-kumo-subtle'
  // With nothing made yet there is nothing to look through, so no tabs or controls: only what to do about it, in the middle.
  const nothing = library.status === 'ready' && all.length === 0

  return (
    <PageLayout
      fill={nothing}
      footer={narrow && !nothing ? toolbar : undefined}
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
              {/* A word of it at least on a narrow screen, where New is its icon alone: a compass by itself says little. */}
              {narrow
                ? <Button icon={DiscoverCircleIcon} aria-label="Explore blueprints" onClick={onExplore}>Explore</Button>
                : <Button icon={DiscoverCircleIcon} onClick={onExplore}>Explore blueprints</Button>}
            </HeaderBubble>
            <HeaderBubble origin="end">{startNew}</HeaderBubble>
          </div>
        </>
      )}
    >
      {nothing ? (
        <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 pt-2 pb-8">
          {problem && <p role="alert" className="px-4 text-center text-base text-kumo-subtle">{problem}</p>}
          <EmptyState
            icon={LibrariesIcon}
            title="Nothing in your library yet"
            description="The gadgets and other things your chats make are kept here, to open, star and share. Ask for something in a chat, or start from a blueprint."
            actions={[
              formats.length > 0
                ? { label: 'Make something', icon: PlusSignIcon, variant: 'primary', menu: newItems }
                : { label: 'Make something', icon: PlusSignIcon, variant: 'primary', onClick: () => onNew() },
              { label: 'Explore blueprints', icon: DiscoverCircleIcon, onClick: onExplore },
            ]}
          />
        </div>
      ) : (
        <div onKeyDown={resultKeys} className="mx-auto flex w-full max-w-3xl flex-col pt-2 pb-8">
          <Tabs value={current} onValueChange={onTabChange} tabs={tabs} aria-label="Library" scrolls align="start" end={narrow ? undefined : toolbar} className="gap-4">
            {/* The one panel, whichever tab it is of: the list is the same one, of what the tab has. */}
            <Tabs.Panel value={current} className="flex flex-col gap-4">
              {problem && <p role="alert" className="px-4 text-center text-base text-kumo-subtle">{problem}</p>}
              {library.status === 'loading' && <p role="status" className="appears-late px-4 text-center text-base text-kumo-subtle">Loading the library…</p>}
              {library.status === 'failed' && (
                <p className={note}>
                  Couldn’t load the library: {library.message}
                  <Button variant="ghost" onClick={library.retry}>Try again</Button>
                </p>
              )}
              {all.length > 0 && inTab.length === 0 && (
                <EmptyState
                  size="section"
                  tinted
                  icon={LibrariesIcon}
                  title="Nothing here yet"
                  actions={[{ label: 'Show all', onClick: () => onTabChange(ALL_TAB) }]}
                />
              )}
              {inTab.length > 0 && shown.length === 0 && <NoMatches onShowAll={list.showAll} />}
              {groups.length > 0 && (
                // Another tab, order or view is another list, cut to rather than moved to row by row.
                <div key={`${current}:${list.mode}:${list.order.id}`}>
                  {list.mode === 'list'
                    ? (
                        <GroupedList
                          groups={groups.map(({ key, label, entries }) => ({
                            key,
                            label,
                            rows: entries.map(({ value, time }) => ({ key: outputKey(value), content: <LibraryRow {...propsOf(value)} detail={outputDetail(value)} time={time} /> })),
                            onReorder: key === 'starred' ? reorderStarred : undefined,
                          }))}
                        />
                      )
                    : (
                        <CardGrid
                          large
                          groups={groups.map(({ key, label, entries }) => ({
                            key,
                            label,
                            cards: entries.map(({ value, time }) => ({
                              key: outputKey(value),
                              content: (
                                <VisualLibraryCard
                                  {...propsOf(value)}
                                  bytes={thumbnailBytesOf?.(value)}
                                  cardRef={observeCard?.(value)}
                                  kind={(value.output ?? APP).noun}
                                  workspace={{ ...outputWorkspace(value, looks), href: workspaceHref?.(value), onSelect: () => onOpenWorkspace(value) }}
                                  owner={value.owner ?? (me && { ...me, you: true })}
                                  time={time}
                                />
                              ),
                            })),
                            onReorder: key === 'starred' ? reorderStarred : undefined,
                          }))}
                        />
                      )}
                </div>
              )}
            </Tabs.Panel>
          </Tabs>
        </div>
      )}
    </PageLayout>
  )
}
