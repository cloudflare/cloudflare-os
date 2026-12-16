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
  // By what the looks say: the list is published again far more often than a look changes (with
  // each unread, mute or bit of activity), and the object is the same one until a look changes, so
  // that what is drawn from it is not drawn again for nothing.
  const said = useMemo(
    () => JSON.stringify(listed?.status === 'ready' ? listed.workspaces.flatMap(({ id, look }) => (look ? [[id, look] as const] : [])).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : []),
    [listed],
  )
  return useMemo((): WorkspaceLooksById => Object.fromEntries(JSON.parse(said) as [string, WorkspaceLook][]), [said])
}
