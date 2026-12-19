import { useRef } from 'react'
import { Button } from '@gadgets/ui'
import { LIBRARY_BUTTON_FOCUS, LIBRARY_FOCUS } from '@/blocks/LibraryButton'
import { LibrariesIcon, PanelRightCloseIcon } from '@/components/icons'
import { passFocus, useTakesFocus } from '@/hooks/focusHandoff'
import { LibraryList, type LibraryListProps } from './LibraryList'

/** How wide the library is along the window's far edge: narrow, as a list is, so that what it opens is wide. */
export const LIBRARY_SIDEBAR_WIDTH = 248

export type LibrarySidebarProps = Omit<LibraryListProps, 'onTint'> & {
  /** Puts it away. */
  onHide: () => void
}

/**
 * The library beside a chat, along the window's far edge as the sidebar is along its near one: what
 * the chat's workspace has made and can reach (`LibraryList`), the one shown beside the chat
 * marked, there for as long as it is not put away, on this device. Its header names it and puts it
 * away; how many it has is on the button that brings it back (`LibraryButton`), as here it is shown.
 */
export const LibrarySidebar = ({ onHide, ...list }: LibrarySidebarProps) => {
  // Brought out by its button, it has focus, on its own button that puts it away again; put away
  // by that, the button that brings it back has it.
  const hideButton = useRef<HTMLButtonElement>(null)
  useTakesFocus(LIBRARY_FOCUS, hideButton)
  const hide = (
    <Button
      ref={hideButton}
      variant="ghost"
      icon={PanelRightCloseIcon}
      aria-label="Hide the library"
      title="Hide the library"
      onClick={() => {
        passFocus(LIBRARY_BUTTON_FOCUS)
        onHide()
      }}
      className="text-kumo-subtle"
    />
  )
  return (
    <aside
      aria-label="Library"
      className="flex min-h-0 flex-1 flex-col"
    >
      <header className="flex h-[60px] shrink-0 items-center gap-2 ps-1 pe-2">
        <h2 className="flex min-w-0 flex-1 items-center gap-2 ps-2 text-(length:--control-text) font-medium text-kumo-default">
          <LibrariesIcon aria-hidden="true" className="size-5 shrink-0 text-kumo-subtle" />
          Library
        </h2>
        {hide}
      </header>
      <div className="flex min-h-0 flex-1 flex-col pe-2">
        <LibraryList key={list.workspaceId} {...list} />
      </div>
    </aside>
  )
}
