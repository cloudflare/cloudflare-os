import { useMemo, useSyncExternalStore } from 'react'
import { focusFor, paneFocus } from '@/aside/PaneFocus'
import { draftFocusOf } from './viewing'

/**
 * What the viewer is looking at in the pane beside the page, for the composer of a chat in
 * `workspaceId` to offer its message (`Composer`'s `viewing`): `chatId`'s, or with none, one
 * still to start there. Nothing where a message there could not say it (`focusFor`), and the
 * same object for as long as it says the same.
 */
export const useViewing = (workspaceId: string | undefined, chatId?: number) => {
  const offer = focusFor(useSyncExternalStore(paneFocus.subscribe, paneFocus.getSnapshot), workspaceId, chatId)
  return useMemo(() => offer && draftFocusOf(offer), [offer])
}
