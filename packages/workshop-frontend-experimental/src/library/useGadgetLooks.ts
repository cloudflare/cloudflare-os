import { useMemo } from 'react'
import type { GadgetLook, OutputRef } from '@/prefs/preferenceFields'
import { outputKey } from './libraryList'
import { useLibrarySnapshot } from './OutputsFeedContext'

/**
 * How a gadget's icon is drawn, for each the library has: as the gadget has it
 * (`OutputSummary.look`), which its agent guessed or someone set since, and which is the same for
 * everyone who sees it. One with none is drawn as what it was made as. For what is drawn from
 * something other than the library's own row, such as a pin or a card in a chat, so that it shows
 * the gadget as it is now.
 */
export const useGadgetLooks = () => {
  const { library } = useLibrarySnapshot()
  // The same function until a look changes, so that what is drawn from it is not drawn again for nothing.
  return useMemo(() => {
    const looks = new Map(library.status === 'ready' ? library.outputs.flatMap((output) => (output.look ? [[outputKey(output), output.look] as const] : [])) : [])
    return (gadget: OutputRef): GadgetLook | undefined => looks.get(outputKey(gadget))
  }, [library])
}
