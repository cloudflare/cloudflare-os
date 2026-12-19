import { SidePane } from '@/blocks/SidePane'
import { LibraryList, type LibraryListProps } from './LibraryList'
import { libraryCount } from './useChatLibrary'

export type AsideLibraryProps = Omit<LibraryListProps, 'onTint' | 'current'> & {
  /** Puts it away. */
  onHide: () => void
}

/**
 * The library's list as the side pane, on a narrow screen, where there is no room for it beside
 * the page: over the chat, as what is shown beside it is, until put away or one of them is shown.
 */
export const AsideLibrary = ({ onHide, ...list }: AsideLibraryProps) => (
  <SidePane placement="beside" library={{ count: libraryCount(list.library) }} onHide={onHide} narrow>
    <div className="flex min-h-0 flex-1 flex-col px-3 pt-4">
      <LibraryList key={list.workspaceId} {...list} onTint />
    </div>
  </SidePane>
)
