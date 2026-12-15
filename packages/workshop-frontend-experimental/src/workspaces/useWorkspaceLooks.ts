import { useContext } from 'react'
import { MAX_WORKSPACE_LOOKS, type WorkspaceLook } from '@/prefs/preferenceFields'
import type { UserPreferences } from '@/prefs/UserPreferences'
import { usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { WorkspacesContext } from './WorkspacesContext'

/** How each workspace's icon is drawn, by the workspace's id. One that is not there is drawn as any is. */
export type WorkspaceLooksById = Readonly<Partial<Record<string, WorkspaceLook>>>

/**
 * A look as the user chose it, and for what they left out, as it was guessed (`guessed`, the
 * server's: `WorkspaceMetadata.look`, `GadgetSummary.look`).
 */
export const lookOver = <Look extends object>(guessed: Look | undefined, chosen: Look | undefined): Look | undefined => {
  if (!guessed || !chosen) return chosen ?? guessed
  const set = Object.entries(chosen).filter(([, value]) => value !== undefined)
  return { ...guessed, ...Object.fromEntries(set) }
}

/**
 * How each workspace's icon is drawn, by the workspace's id: as the user has it, which their
 * preferences keep (`workspaceLooks`), or else as it was guessed when the workspace was named
 * (`WorkspaceMetadata.look`). A look for a workspace that is no longer listed is only never asked
 * for.
 */
export const useWorkspaceLooks = (): WorkspaceLooksById => {
  const chosen = usePreferencesSnapshot().workspaceLooks
  // Without the list, as in the gallery, only what the user chose.
  const listed = useContext(WorkspacesContext)?.state
  if (listed?.status !== 'ready') return chosen
  const guessed = listed.workspaces.flatMap(({ id, look }) => (look ? [[id, lookOver(look, chosen[id])] as const] : []))
  return guessed.length ? { ...chosen, ...Object.fromEntries(guessed) } : chosen
}

/**
 * Has a workspace's icon drawn as `look` from now on, wherever it is drawn, in the user's
 * preferences: for the MAX_WORKSPACE_LOOKS last set, the oldest going first.
 */
export const setWorkspaceLook = (preferences: UserPreferences, id: string, look: WorkspaceLook) =>
  preferences.change(({ workspaceLooks }) => {
    const others = Object.entries(workspaceLooks).filter(([other]) => other !== id)
    return { workspaceLooks: Object.fromEntries([...others, [id, look]].slice(-MAX_WORKSPACE_LOOKS)) }
  })
