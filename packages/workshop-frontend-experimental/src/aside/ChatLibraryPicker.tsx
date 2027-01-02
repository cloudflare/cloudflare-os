import { useSearch } from '@tanstack/react-router'
import { Button, HeaderBubble } from '@gadgets/ui'
import { PanelRightOpenIcon } from '@/components/icons'
import { LIBRARY_PICKER, LibraryPicker } from '@/blocks/LibraryPicker'
import { useGadgetLooks } from '@/library/useGadgetLooks'
import { usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { parseAsideRef } from './asideItems'
import { asideItemIcon } from './asideItemIcon'
import { useSharedChatLibrary } from './ChatLibraryContext'
import { lastShownOf } from './lastShown'
import { useAsideNavigation, type BesideRef } from './useAsideNavigation'
import { useChatLibrary } from './useChatLibrary'

/**
 * The library's button at the end of a chat's header, or of a new chat's in a workspace: what the
 * workspace has made, to show beside it. Its own component, so that what it reads renders it alone,
 * not the chat. While something is shown beside the chat the button is in the side pane's header
 * instead, which it slides over to and back from (`LIBRARY_PICKER`), and on to the chat a new
 * chat becomes.
 *
 * Before it, once the pane has been put away, is the way to have it back in one click: a button
 * that shows what was last beside this page again (`lastShownOf`), for as long as the library has it.
 */
export const ChatLibraryPicker = ({ workspaceId, chatId }: BesideRef) => {
  const shared = useSharedChatLibrary(workspaceId, chatId)
  const fallback = useChatLibrary(shared ? undefined : { workspaceId, chatId })
  const { items, reading } = shared ?? fallback
  const shown = useSearch({ strict: false, select: (search) => search.open })
  const aside = useAsideNavigation()
  const gadgetLook = useGadgetLooks()
  const again = lastShownOf(usePreferencesSnapshot(), items, workspaceId, chatId)
  if (parseAsideRef(shown)) return null
  return (
    <div className="flex items-center gap-1.5">
    {again && (
      <HeaderBubble origin="end">
        <Button
          icon={PanelRightOpenIcon}
          aria-label={`Show ${again.title} again`}
          title={`Show ${again.title} again`}
          onClick={() => aside.show(again.key, { workspaceId, chatId })}
        />
      </HeaderBubble>
    )}
    <HeaderBubble name={LIBRARY_PICKER} origin="end">
      <LibraryPicker
        items={items.map((item) => ({ key: item.key, title: item.title, icon: asideItemIcon(item, gadgetLook) }))}
        reading={reading}
        onSelect={(key) => aside.show(key, { workspaceId, chatId })}
        align="end"
      />
    </HeaderBubble>
    </div>
  )
}
