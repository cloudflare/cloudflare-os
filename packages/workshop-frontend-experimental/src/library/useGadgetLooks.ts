import { useMemo } from 'react'
import { MAX_GADGET_LOOKS, type GadgetLook, type OutputRef } from '@/prefs/preferenceFields'
import type { UserPreferences } from '@/prefs/UserPreferences'
import { usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { lookOver } from '@/workspaces/useWorkspaceLooks'
import { outputKey } from './libraryList'
import { useLibrarySnapshot } from './OutputsFeedContext'

/**
 * How a gadget's icon is drawn, for each the library has: as the user has it, which their
 * preferences keep (`gadgetLooks`), or else as the agent that created it guessed
 * (`OutputSummary.look`). One with neither has none, and is drawn as what it was made as.
 */
export const useGadgetLooks = () => {
  const chosen = usePreferencesSnapshot().gadgetLooks
  const { library } = useLibrarySnapshot()
  // The same function until a look changes, so that what is drawn from it is not drawn again for nothing.
  return useMemo(() => {
    const guessed = new Map(library.status === 'ready' ? library.outputs.flatMap((output) => (output.look ? [[outputKey(output), output.look] as const] : [])) : [])
    return (gadget: OutputRef): GadgetLook | undefined => lookOver(guessed.get(outputKey(gadget)), chosen[outputKey(gadget)])
  }, [chosen, library])
}

/**
 * Has a gadget's icon drawn as `look` from now on, wherever it is drawn, in the user's
 * preferences: for the MAX_GADGET_LOOKS last set, the oldest going first.
 */
export const setGadgetLook = (preferences: UserPreferences, gadget: OutputRef, look: GadgetLook) =>
  preferences.change(({ gadgetLooks }) => {
    const others = Object.entries(gadgetLooks).filter(([other]) => other !== outputKey(gadget))
    return { gadgetLooks: Object.fromEntries([...others, [outputKey(gadget), look]].slice(-MAX_GADGET_LOOKS)) }
  })
