import { createContext, useContext } from 'react'
import type { AdminUsageBlueprint, AdminUsageGadget, AdminUsagePerson, NamedUser } from '@gadgets/workshop-shared/api'

/**
 * What an Insights dialog shows: a person, a gadget, a gatekeeper or a blueprint, with what the list
 * or dialog it was chosen from knew of it, for its header while the rest is read.
 */
export type UsageItem =
  | { kind: 'person'; person: NamedUser | AdminUsagePerson }
  | { kind: 'gadget'; ref: number; title: string; workspaceTitle?: string; owner?: NamedUser; row?: AdminUsageGadget }
  | { kind: 'gatekeeper'; vendorId: string; name?: string }
  | { kind: 'blueprint'; ref: number; title: string; row?: AdminUsageBlueprint }

/** Which one an item is, whatever was known of it, so that the same one is not shown twice over. */
export const usageItemKey = (item: UsageItem) => {
  switch (item.kind) {
    case 'person': return `person:${item.person.id}`
    case 'gadget': return `gadget:${item.ref}`
    case 'gatekeeper': return `gatekeeper:${item.vendorId}`
    case 'blueprint': return `blueprint:${item.ref}`
  }
}

/** A gadget as a list has it, as an item to show. */
export const gadgetItem = (gadget: AdminUsageGadget): UsageItem => ({
  kind: 'gadget', ref: gadget.ref, title: gadget.title, workspaceTitle: gadget.workspaceTitle, owner: gadget.owner, row: gadget,
})

/**
 * The dialog's items after `item` is shown: on top, or where it is already among them, back to it,
 * so that the way back never passes the same one twice.
 */
export const shownAfter = (shown: UsageItem[], item: UsageItem): UsageItem[] => {
  const at = shown.findIndex((each) => usageItemKey(each) === usageItemKey(item))
  return at >= 0 ? shown.slice(0, at + 1) : [...shown, item]
}

/**
 * Shows an item in the one Insights dialog: in place of the list, or over the dialog it was chosen
 * in, which Back returns to; or, where it is already on the way back, back to it.
 */
export const ShowUsageContext = createContext<(item: UsageItem) => void>(() => {})

/** `ShowUsageContext`'s showing. */
export const useShowUsage = () => useContext(ShowUsageContext)
