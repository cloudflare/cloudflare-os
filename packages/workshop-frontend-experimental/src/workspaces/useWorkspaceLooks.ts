import { useContext } from 'react'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { WorkspacesContext } from './WorkspacesContext'

/** How each workspace's icon is drawn, by the workspace's id. One that is not there is drawn as any is. */
export type WorkspaceLooksById = Readonly<Partial<Record<string, WorkspaceLook>>>

/**
 * A look with what `over` says drawn over it, field by field: what `over` leaves out stays as
 * `under` has it.
 */
export const lookOver = <Look extends object>(under: Look | undefined, over: Look | undefined): Look | undefined => {
  if (!under || !over) return over ?? under
  const set = Object.entries(over).filter(([, value]) => value !== undefined)
  return { ...under, ...Object.fromEntries(set) }
}

/**
 * How each workspace's icon is drawn, by the workspace's id: as the workspace has it
 * (`WorkspaceMetadata.look`), which is the same for everyone who sees it. Under that is what the
 * user's preferences kept (`workspaceLooks`) when a look was each user's own: it is still drawn
 * for a workspace that has been given none since, and is no longer written.
 */
export const useWorkspaceLooks = (): WorkspaceLooksById => {
  const kept = usePreferencesSnapshot().workspaceLooks
  // Without the list, as in the gallery, only what the preferences kept.
  const listed = useContext(WorkspacesContext)?.state
  if (listed?.status !== 'ready') return kept
  const shared = listed.workspaces.flatMap(({ id, look }) => (look ? [[id, lookOver(kept[id], look)] as const] : []))
  return shared.length ? { ...kept, ...Object.fromEntries(shared) } : kept
}
