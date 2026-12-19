import type { OutputSummary } from '@gadgets/workshop-shared/api'
import type { AsideItem } from '@/aside/asideItems'
import type { FileListItemProps } from '@/blocks/FileListItem'
import { appPinSource } from '@/blocks/pinDrag'
import { withEdits } from '@/library/libraryEdits'
import { outputTitle } from '@/library/libraryList'
import { useLibrary } from '@/library/OutputsFeedContext'
import { useSidebarPinning } from '@/library/pinnedApps'
import { useGadgetLooks } from '@/library/useGadgetLooks'
import { useLibraryActions } from '@/library/useLibraryActions'
import { gadgetAsks } from './WorkspaceSummaries'
import { useWorkspaceSummaries } from './WorkspaceSummariesContext'

export type LibraryRowsOptions = {
  /** Where an item opens beside the page, for what has no page of its own. */
  itemHref?: (item: AsideItem) => string
  /** An output's own page, which its row links to so that it opens on its own in another tab, and which sharing it from its more menu lets people in to. */
  outputHref?: (output: OutputSummary) => string
  /** Goes to an output's settings, from its more menu. */
  onOpenSettings?: (output: OutputSummary) => void
}

/**
 * What a row of a workspace's library has beside its title and icon, wherever it is listed: its
 * more menu for whoever builds in the workspace, as the Library page has (`useLibraryActions`),
 * its link, how many things it asks of the user, its pin to the sidebar and what dragging it there
 * pins. `outputs` are the library's with this visit's `edits`, such as a rename, over them; `problem`
 * is why the last of those failed, and `dialogs` are what they ask with.
 */
export const useLibraryRows = (workspaceId: string, { itemHref, outputHref, onOpenSettings }: LibraryRowsOptions) => {
  const library = useLibrary()
  const gadgetLook = useGadgetLooks()
  const read = library.status === 'ready' ? library.outputs : []
  const { edits, actionsOf, problem, dialogs } = useLibraryActions({ read, outputHref, onOpenSettings })
  const outputs = withEdits(read, edits)
  const sidebarOf = useSidebarPinning()
  // What each gadget asks of the user, which its own pane asks when it is opened.
  const summaries = useWorkspaceSummaries()
  const outputOf = (item: AsideItem) =>
    item.kind === 'output' ? outputs.find((output) => output.workspaceId === workspaceId && output.workpieceId === item.output.workpieceId) : undefined
  const waitingOf = (item: AsideItem) => (item.kind === 'output' ? gadgetAsks(summaries, workspaceId, item.output.workpieceId) : 0)
  const rowOf = (item: AsideItem): Pick<FileListItemProps, 'href' | 'more' | 'waiting' | 'sidebar' | 'pin'> => {
    const output = outputOf(item)
    return {
      // Opened in another tab, an output is on its own page, as the Library opens it, not beside the page.
      href: output && outputHref ? outputHref(output) : itemHref?.(item),
      more: output && actionsOf(output),
      waiting: waitingOf(item),
      sidebar: output && sidebarOf(output),
      // An output, which is dragged to the sidebar to be pinned there.
      pin: output && appPinSource({ workspaceId, workpieceId: output.workpieceId, title: outputTitle(output), icon: output.output?.icon, look: gadgetLook(output) }),
    }
  }
  return { library, outputs, edits, rowOf, waitingOf, problem, dialogs }
}
