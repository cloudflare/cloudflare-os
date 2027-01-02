import { createContext, useContext, type ReactNode } from 'react'
import { chatLibraryKey } from './ChatLibraryContext'

/**
 * The library as the app frame draws it (`useSettledLibrary`), for the button at the end of a
 * chat's header (`ChatLibraryButton`): how many are in it, and while something is shown beside the
 * chat, its list to open over the chat (`LibraryList`, which closes it on a pick). Apart from
 * `ChatLibraryContext`, which the chat reads too, so that the chat is not drawn again with it.
 */
export type LibraryPicker = {
  key: string
  count: number
  reading: boolean
  list: ((close: () => void) => ReactNode) | undefined
}

export const LibraryPickerContext = createContext<LibraryPicker | null>(null)

/** The frame's picker for this chat, or a new chat in this workspace, if that is the one it has. */
export const useLibraryPicker = (workspaceId: string, chatId?: number): LibraryPicker | undefined => {
  const picker = useContext(LibraryPickerContext)
  return picker?.key === chatLibraryKey(workspaceId, chatId) ? picker : undefined
}
