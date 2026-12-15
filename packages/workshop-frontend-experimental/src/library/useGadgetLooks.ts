import { useMemo, useRef } from 'react'
import { sameGadgetLook } from '@/components/gadgetLook'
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

const EMPTY_LOOKS = new Map<string, GadgetLook>()

const sameLooksMap = (a: ReadonlyMap<string, GadgetLook>, b: ReadonlyMap<string, GadgetLook>): boolean => {
  if (a.size !== b.size) return false
  for (const [key, value] of a) {
    if (!sameGadgetLook(value, b.get(key))) return false
  }
  return true
}

export const useGadgetLooks = () => {
  const { library } = useLibrarySnapshot()
  const outputs = library.status === 'ready' ? library.outputs : undefined
  // Rebuild only when the library's outputs array changes, and keep the previous lookup identity
  // whenever no gadget's look actually changed (avoiding serializing 1 KiB custom SVG paths on
  // every render or streaming message update).
  const prev = useRef<{ map: ReadonlyMap<string, GadgetLook>; lookup: (gadget: OutputRef) => GadgetLook | undefined }>({
    map: EMPTY_LOOKS,
    lookup: () => undefined,
  })
  return useMemo(() => {
    const next = new Map<string, GadgetLook>()
    for (const output of outputs ?? []) {
      if (output.look) next.set(outputKey(output), output.look)
    }
    if (sameLooksMap(prev.current.map, next)) return prev.current.lookup
    const lookup = (gadget: OutputRef): GadgetLook | undefined => next.get(outputKey(gadget))
    prev.current = { map: next, lookup }
    return lookup
  }, [outputs])
}
