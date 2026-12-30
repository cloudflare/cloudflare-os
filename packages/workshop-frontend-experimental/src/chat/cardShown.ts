import type { DisclosureStore } from './DisclosureStore'

export type CardShownKeys = { shown: string; hidden: string }

/**
 * Disclosure keys for one action's exact request and resource-card expansion, keyed by `actionId`
 * rather than feed row key: `loadEarlier` can replace `waiting:action:<id>` with `action:<seq>`
 * for the same action, and prepending an earlier card in the same turn can change `byDefault`.
 * Keeping explicit shown/hidden choices (as `thinkingShown.ts` does) prevents either event from
 * flipping a choice the viewer already made.
 */
export const actionRequestKey = (actionId: number) => `action:${actionId}:request`

export const cardShownKeys = (actionId: number): CardShownKeys => ({
  shown: `action:${actionId}:card-shown`,
  hidden: `action:${actionId}:card-hidden`,
})

/** Whether the action card preview is expanded: the viewer's choice when made, else `byDefault`. */
export const isCardExpanded = (open: Pick<ReadonlySet<string>, 'has'>, keys: CardShownKeys, byDefault: boolean) =>
  open.has(keys.shown) || (!open.has(keys.hidden) && byDefault)

/** Flips the card's expanded state and records the explicit viewer choice. */
export const toggleCardExpanded = (store: DisclosureStore, keys: CardShownKeys, byDefault: boolean) => {
  const next = !isCardExpanded({ has: store.isOpen }, keys, byDefault)
  if (store.isOpen(keys.shown) !== next) store.toggle(keys.shown)
  if (store.isOpen(keys.hidden) === next) store.toggle(keys.hidden)
}
