import { useMemo, useSyncExternalStore } from 'react'
import { focusFor, paneFocus } from '@/aside/PaneFocus'
import type { GadgetLook } from '@/prefs/preferenceFields'
import { draftFocusOf } from './viewing'

/**
 * What the viewer is looking at in the pane beside the page, for the composer of a chat in
 * `workspaceId` to offer its message (`Composer`'s `viewing`): `chatId`'s, or with none, one
 * still to start there. Nothing where a message there could not say it (`focusFor`), and the
 * same object for as long as it says the same.
 */
export const useViewing = (
  workspaceId: string | undefined,
  chatId?: number,
  liveLooks?: ReadonlyMap<number, GadgetLook | undefined>,
) => {
  const offer = focusFor(useSyncExternalStore(paneFocus.subscribe, paneFocus.getSnapshot), workspaceId, chatId)
  const hasLive = offer !== undefined && liveLooks?.has(offer.focus.gadgetId) === true
  const liveLook = hasLive ? liveLooks.get(offer.focus.gadgetId) : undefined
  // Memoized on this gadget's own live look so unrelated workpiece updates keep `viewing` stable.
  return useMemo(
    () => offer && draftFocusOf(offer, liveLooks),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [offer, hasLive, liveLook],
  )
}

