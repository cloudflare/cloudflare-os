import { createContext, useContext } from 'react'
import type { WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'

export type ActiveWorkspaceContextValue = {
  /** The workspace currently active in the sidebar, or undefined while loading / creating the default. */
  activeWorkspace: WorkspaceMetadataWithTimestamps | undefined
  /** The id of the active workspace, including a freshly created one before the feed lists it. */
  activeWorkspaceId: string | undefined
  /** True while creating a brand-new user's default workspace or creating one on demand. */
  creating: boolean
  /** Switches the active workspace and remembers the choice. */
  selectWorkspace: (id: string) => void
  /** Creates a new workspace, selects it as active, and resolves to its id. */
  createWorkspace: () => Promise<string>
}

export const ActiveWorkspaceContext = createContext<ActiveWorkspaceContextValue | null>(null)

/** The user's active workspace and switcher actions. Must be used beneath `ActiveWorkspaceProvider`. */
export const useActiveWorkspace = (): ActiveWorkspaceContextValue => {
  const value = useContext(ActiveWorkspaceContext)
  if (!value) throw new Error('useActiveWorkspace must be used inside ActiveWorkspaceProvider')
  return value
}
