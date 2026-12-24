import { LibrariesIcon, PlusSignIcon } from '@/components/icons'
import type { BlueprintOutput } from '@gadgets/workshop-shared/api'
import { workspaceAsideItems, type AsideItem } from '@/aside/asideItems'
import { asideItemIcon } from '@/aside/asideItemIcon'
import { FileListItem } from '@/blocks/FileListItem'
import { Button, EmptyState, ListGroup, ListToolbar, NoMatches, useListView, useNarrowScreen } from '@gadgets/ui'
import { NewOutputItems, NewOutputMenu } from '@/library/NewOutputMenu'
import { useGadgetLooks } from '@/library/useGadgetLooks'
import { startableFormats, useOutputFormats } from '@/library/useOutputFormats'
import { libraryItemList } from './libraryItemList'
import { useLibraryRows, type LibraryRowsOptions } from './useLibraryRows'

export type WorkspaceLibraryListProps = LibraryRowsOptions & {
  workspaceId: string
  onOpenItem: (item: AsideItem) => void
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
  const gadgetLook = useGadgetLooks()
  const { library, outputs, rowOf, waitingOf, problem, dialogs } = useLibraryRows(workspaceId, { itemHref, outputHref, onOpenSettings })
  const items = library.status === 'ready' ? workspaceAsideItems(workspaceId, undefined, outputs, []) : []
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
                onSelect={() => onOpenItem(item)}
                {...rowOf(item)}
              />
            ))}
          </ListGroup>
        ))}
      </div>
      {dialogs}
    </div>
  )
}
