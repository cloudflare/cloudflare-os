import { createContext, useContext } from 'react'
import type { AdminUsageBlueprint, AdminUsageGadget, AdminUsagePerson, AdminUsageWorkspace, NamedUser } from '@gadgets/workshop-shared/api'

/**
 * What an Insights row opens: a person, a gadget, a workspace, a gatekeeper or a blueprint, with
 * what the list or dialog it was chosen from knew of it, for a header while the rest is read.
 */
export type UsageItem =
  | { kind: 'person'; person: NamedUser | AdminUsagePerson }
  | { kind: 'gadget'; ref: number; title: string; workspaceTitle?: string; workspaceRef?: number; owner?: NamedUser; row?: AdminUsageGadget }
  | { kind: 'workspace'; ref: number; title?: string; owner?: NamedUser; row?: AdminUsageWorkspace }
  | { kind: 'gatekeeper'; vendorId: string; name?: string }
  | { kind: 'blueprint'; ref: number; title: string; row?: AdminUsageBlueprint }

/** A gadget as a list has it, as an item to show. */
export const gadgetItem = (gadget: AdminUsageGadget): UsageItem => ({
  kind: 'gadget', ref: gadget.ref, title: gadget.title, workspaceTitle: gadget.workspaceTitle, workspaceRef: gadget.workspaceRef, owner: gadget.owner, row: gadget,
})

/**
 * Shows an item, where something above the lists does (`UsageDialogs`); without one, no row opens,
 * and a row is not drawn as one that does.
 */
export const ShowUsageContext = createContext<((item: UsageItem) => void) | undefined>(undefined)

/** `ShowUsageContext`'s showing, if there is one. */
export const useShowUsage = () => useContext(ShowUsageContext)

/** A workspace as a list has it, as an item to show. */
export const workspaceItem = (workspace: AdminUsageWorkspace): UsageItem => ({
  kind: 'workspace', ref: workspace.ref, title: workspace.title, owner: workspace.owner, row: workspace,
})
