import { useContext, useMemo } from 'react'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { WorkspacesContext } from './WorkspacesContext'

/** How each workspace's icon is drawn, by the workspace's id. One that is not there is drawn as any is. */
export type WorkspaceLooksById = Readonly<Partial<Record<string, WorkspaceLook>>>

/**
 * How each workspace's icon is drawn, by the workspace's id: as the workspace has it
 * (`WorkspaceMetadata.look`), which is the same for everyone who sees it. None without the list
 * of workspaces, as in the gallery.
 */
export const useWorkspaceLooks = (): WorkspaceLooksById => {
  const listed = useContext(WorkspacesContext)?.state
  // The same object until the list changes, so that what is drawn from it is not drawn again for nothing.
  return useMemo(
    () => (listed?.status === 'ready' ? Object.fromEntries(listed.workspaces.flatMap(({ id, look }) => (look ? [[id, look] as const] : []))) : {}),
    [listed],
  )
}
