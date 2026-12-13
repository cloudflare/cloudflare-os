import type { UsageItem } from './usageShow'

/** Which one an item is, whatever was known of it, so that the same one is not shown twice over. */
export const usageItemKey = (item: UsageItem) => {
  switch (item.kind) {
    case 'person': return `person:${item.person.id}`
    case 'gadget': return `gadget:${item.ref}`
    case 'workspace': return `workspace:${item.ref}`
    case 'gatekeeper': return `gatekeeper:${item.vendorId}`
    case 'blueprint': return `blueprint:${item.ref}`
  }
}

/**
 * The dialog's items after `item` is shown: on top, or where it is already among them, back to it,
 * so that the way back never passes the same one twice.
 */
export const shownAfter = (shown: UsageItem[], item: UsageItem): UsageItem[] => {
  const at = shown.findIndex((each) => usageItemKey(each) === usageItemKey(item))
  return at >= 0 ? shown.slice(0, at + 1) : [...shown, item]
}
