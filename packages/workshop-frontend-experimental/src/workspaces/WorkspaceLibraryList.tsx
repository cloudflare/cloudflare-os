import { LibrariesIcon, PlusSignIcon } from '@/components/icons'
import type { BlueprintOutput, OutputSummary } from '@gadgets/workshop-shared/api'
import { workspaceAsideItems, type AsideItem } from '@/aside/asideItems'
import { asideItemIcon } from '@/aside/asideItemIcon'
import { FileListItem } from '@/blocks/FileListItem'
import { appPinSource } from '@/blocks/pinDrag'
import { outputTitle } from '@/library/libraryList'
import { Button, EmptyState, ListGroup, ListToolbar, NoMatches, useListView, useNarrowScreen } from '@gadgets/ui'
import { withEdits } from '@/library/libraryEdits'
import { useLibrary } from '@/library/OutputsFeedContext'
import { NewOutputItems, NewOutputMenu } from '@/library/NewOutputMenu'
import { useSidebarPinning } from '@/library/pinnedApps'
import { useGadgetLooks } from '@/library/useGadgetLooks'
import { useLibraryActions } from '@/library/useLibraryActions'
import { startableFormats, useOutputFormats } from '@/library/useOutputFormats'
import { gadgetAsks } from './WorkspaceSummaries'
import { useWorkspaceSummaries } from './WorkspaceSummariesContext'
import { libraryItemList } from './libraryItemList'

export type WorkspaceLibraryListProps = {
  workspaceId: string
  onOpenItem: (item: AsideItem) => void
  /** Where an item opens beside the workspace, for what has no page of its own. */
  itemHref?: (item: AsideItem) => string
  /** An output's own page, which its row links to so that it opens on its own in another tab, and which sharing it from its more menu lets people in to. */
  outputHref?: (output: OutputSummary) => string
  /** Goes to an output's settings, from its more menu. */
  onOpenSettings?: (output: OutputSummary, pickingIcon?: boolean) => void
  /**
   * Starts a chat in the workspace to make something: as `format`, or as whatever is asked for. Its
   * New, at the end of the list's controls, is a menu of the formats, as the Library page's is.
   * Left out, nothing is made from here.
   */
  onMake?: (format?: BlueprintOutput) => void
}

/**
 * What a workspace has made, from the library, latest first until another order is chosen, grouped
 * as that order groups it, each with a more menu for whoever builds in the workspace, as the
 * Library page has (`useLibraryActions`). Over it, a search, the order and filters, and New.
 */
export const WorkspaceLibraryList = ({ workspaceId, onOpenItem, itemHref, outputHref, onOpenSettings, onMake }: WorkspaceLibraryListProps) => {
  const library = useLibrary()
  const gadgetLook = useGadgetLooks()
  const read = library.status === 'ready' ? library.outputs : []
  const { edits, actionsOf, problem, dialogs } = useLibraryActions({ read, outputHref, onOpenSettings })
  const outputs = withEdits(read, edits)
  const items = library.status === 'ready' ? workspaceAsideItems(workspaceId, undefined, outputs, []) : []
  const outputOf = (item: AsideItem) =>
    item.kind === 'output' ? outputs.find((output) => output.workspaceId === workspaceId && output.workpieceId === item.output.workpieceId) : undefined
  const moreOf = (item: AsideItem) => {
    const output = outputOf(item)
    return output && actionsOf(output)
  }
  // Opened in another tab, an output is on its own page, as the Library opens it, not beside the workspace.
  const hrefOf = (item: AsideItem) => {
    const output = outputOf(item)
    return output && outputHref ? outputHref(output) : itemHref?.(item)
  }
  // An output, which is dragged to the sidebar to be pinned there.
  const pinOf = (item: AsideItem) => {
    const output = outputOf(item)
    return output && appPinSource({ workspaceId, workpieceId: output.workpieceId, title: outputTitle(output), icon: output.output?.icon, look: gadgetLook(output) })
  }
  const sidebarOf = useSidebarPinning()
  const sidebarOfItem = (item: AsideItem) => {
    const output = outputOf(item)
    return output && sidebarOf(output)
  }
  // What each gadget asks of the user, which its own pane asks when it is opened.
  const summaries = useWorkspaceSummaries()
  const waitingOf = (item: AsideItem) => (item.kind === 'output' ? gadgetAsks(summaries, workspaceId, item.output.workpieceId) : 0)
  const list = useListView('workspace-library', libraryItemList(items, (item) => waitingOf(item) > 0))
  const shown = list.narrow(items)
  const groups = list.arrange(shown)
  const narrowScreen = useNarrowScreen()
  const formats = startableFormats(useOutputFormats(onMake !== undefined))

  return (
    <div className="flex flex-col gap-4">
      {items.length > 0 && (
        <ListToolbar
          noun="the library"
          search={list.controls.search}
          order={list.controls.order}
          filter={list.controls.filter}
          action={onMake && <NewOutputMenu formats={formats} onNew={onMake} narrow={narrowScreen} />}
        />
      )}
      {problem && <p role="alert" className="px-4 text-center text-base text-kumo-subtle">{problem}</p>}
      {library.status === 'loading' && <p role="status" className="appears-late px-4 text-center text-base text-kumo-subtle">Loading the library…</p>}
      {library.status === 'failed' && (
        <p className="flex items-center justify-center gap-3 px-4 text-base text-kumo-subtle">
          Couldn’t load the library: {library.message}
          <Button variant="ghost" onClick={library.retry}>Try again</Button>
        </p>
      )}
      {library.status === 'ready' && items.length === 0 && (
        <EmptyState
          size="section"
          tinted
          icon={LibrariesIcon}
          title="Nothing made here yet"
          description="The gadgets and files this workspace’s chats make show here, to open beside the page."
          actions={onMake && [
            formats.length > 0
              ? { label: 'Make something', icon: PlusSignIcon, variant: 'primary', menu: <NewOutputItems formats={formats} onNew={onMake} /> }
              : { label: 'Make something', icon: PlusSignIcon, variant: 'primary', onClick: () => onMake() },
          ]}
        />
      )}
      {items.length > 0 && shown.length === 0 && <NoMatches onShowAll={list.showAll} />}
      {/* Another order is another list, cut to rather than moved to row by row. */}
      <div key={list.order.id} className="flex flex-col gap-3">
        {groups.map(({ key, label, entries }) => (
          <ListGroup key={key} label={label}>
            {entries.map(({ value: item, time }) => (
              <FileListItem
                key={item.key}
                title={item.title}
                icon={asideItemIcon(item, gadgetLook)}
                time={time}
                href={hrefOf(item)}
                onSelect={() => onOpenItem(item)}
                more={moreOf(item)}
                waiting={waitingOf(item)}
                sidebar={sidebarOfItem(item)}
                pin={pinOf(item)}
              />
            ))}
          </ListGroup>
        ))}
      </div>
      {dialogs}
    </div>
  )
}
