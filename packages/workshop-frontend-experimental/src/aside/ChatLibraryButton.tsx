import { useSearch } from '@tanstack/react-router'
import { HeaderBubble, useNarrowScreen } from '@gadgets/ui'
import { LIBRARY_PICKER, LibraryButton } from '@/blocks/LibraryButton'
import { parseAsideRef } from './asideItems'
import { useSharedChatLibrary } from './ChatLibraryContext'
import { useLibraryPicker } from './LibraryPickerContext'
import { useLibraryOut, useRoomForLibrary } from './libraryOut'
import { useAsideNavigation, type BesideRef } from './useAsideNavigation'
import { libraryCount, useChatLibrary } from './useChatLibrary'

/**
 * The library's button at the end of a chat's header, or of a new chat's in a workspace: how many
 * things the workspace has. With nothing shown beside the chat it brings the list back along the
 * window's edge (`LibrarySidebar`) while that is put away; with something shown, it opens the same
 * list over the chat (`LibraryPicker`'s `list`), as the list has stepped aside for what is shown,
 * and stays where it is rather than going over to what is shown; as it does where the window has
 * no room for the list along its edge (`useRoomForLibrary`). Its own component, so that what
 * it reads renders it alone, not the chat. Only where what is shown fills the window, with the chat
 * out of sight, is it at the end of the pane's header, which it slides over to (`LIBRARY_PICKER`).
 */
export const ChatLibraryButton = ({ workspaceId, chatId }: BesideRef) => {
  const picker = useLibraryPicker(workspaceId, chatId)
  const shared = useSharedChatLibrary(workspaceId, chatId)
  const fallback = useChatLibrary(picker || shared ? undefined : { workspaceId, chatId }, chatId === undefined)
  const library = shared ?? fallback
  const count = picker?.count ?? libraryCount(library)
  const shown = parseAsideRef(useSearch({ strict: false, select: (search) => search.open })) !== undefined
  const aside = useAsideNavigation()
  const narrow = useNarrowScreen()
  const room = useRoomForLibrary()
  const listOut = useLibraryOut(narrow, shown) && count > 0
  // The list opens over the chat, rather than coming back along the window's edge.
  const over = shown || (!narrow && !room)
  if (listOut || (over && !picker?.list)) return null
  return (
    <HeaderBubble name={LIBRARY_PICKER} origin="end">
      <LibraryButton count={count} reading={picker?.reading ?? library.reading} onShow={over ? undefined : () => aside.showLibrary()} list={over ? picker?.list : undefined} />
    </HeaderBubble>
  )
}
