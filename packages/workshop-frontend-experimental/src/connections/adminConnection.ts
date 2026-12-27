import type { WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'

/**
 * Whether the deployment's admin connection could be offered for a workspace, before asking
 * whether the deployment has it turned on: only to a deployment admin (`admin`, undefined until
 * the server has said), and only in a workspace of their own, since its reads are made as the
 * workspace's owner. That is `workspaceId` where it is listed as theirs (one shared with them
 * names its owner), or where it is the one this page made for them (`ownWorkspaceId`), which is
 * not listed until it has a chat, or, with none yet, the one about to be made for them (`orNew`).
 */
export const mayOfferAdminConnection = ({ admin, workspaces, workspaceId, ownWorkspaceId, orNew = false }: {
  admin: boolean | undefined
  /** The user's workspaces, as far as they are read. */
  workspaces: readonly Pick<WorkspaceMetadataWithTimestamps, 'id' | 'owner'>[] | undefined
  workspaceId?: string
  /** A workspace made for the viewer by the page that asks, by its id. */
  ownWorkspaceId?: string
  orNew?: boolean
}): boolean => {
  if (admin !== true) return false
  if (workspaceId === undefined) return orNew
  if (workspaceId === ownWorkspaceId) return true
  return workspaces?.some(({ id, owner }) => id === workspaceId && owner === undefined) ?? false
}
