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
  // By what the looks say, whatever order the library has its outputs in: it changes far more
  // often than a look does, as with each message anywhere, and the lookup is the same one until
  // a look changes, so that what is drawn from it, such as every row of a chat, is not drawn
  // again for nothing.
  // Read once for each library, not for each time what asks is drawn, as a chat is with each word.
  const said = useMemo(() => {
    const looked = library.status === 'ready' ? library.outputs.flatMap((output) => (output.look ? [[outputKey(output), output.look] as const] : [])) : []
    return JSON.stringify(looked.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  }, [library])
  return useMemo(() => {
    const looks = new Map(JSON.parse(said) as [string, GadgetLook][])
    return (gadget: OutputRef): GadgetLook | undefined => looks.get(outputKey(gadget))
  }, [said])
}
