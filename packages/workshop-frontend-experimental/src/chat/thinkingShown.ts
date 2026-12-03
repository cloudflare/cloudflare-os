import type { DisclosureStore } from './DisclosureStore'

export type ThinkingKeys = { shown: string; hidden: string }

/**
 * Where a reply's row keeps whether how it came about was shown or put away. Both ways are kept, as
 * a choice of the viewer's, rather than one flip of whatever it starts out as: what it starts out as
 * changes with Always show thinking, and a flip would then turn every choice made before around.
 */
export const thinkingKeys = (itemKey: string): ThinkingKeys => ({ shown: `${itemKey}:thinking`, hidden: `${itemKey}:thinking-hidden` })

/** Whether it is shown: as the viewer chose, if they did, and otherwise as it starts out (`byDefault`). */
export const isThinkingShown = (open: Pick<ReadonlySet<string>, 'has'>, keys: ThinkingKeys, byDefault: boolean) =>
  open.has(keys.shown) || (!open.has(keys.hidden) && byDefault)

/** Shows it if it is away, and puts it away if it is shown, keeping that as the viewer's choice. */
export const toggleThinking = (store: DisclosureStore, keys: ThinkingKeys, byDefault: boolean) => {
  const shown = !isThinkingShown({ has: store.isOpen }, keys, byDefault)
  if (store.isOpen(keys.shown) !== shown) store.toggle(keys.shown)
  if (store.isOpen(keys.hidden) === shown) store.toggle(keys.hidden)
}
