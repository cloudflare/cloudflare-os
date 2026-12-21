import type { WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import { joinedWorkspaces } from './workspaceList'

/** The name given to a user's first workspace when created automatically. */
export const DEFAULT_WORKSPACE_TITLE = 'Personal'

/**
 * Picks the user's default (personal/general) workspace where chats started outside of a named
 * project live: prefers a joined workspace titled "Personal", else falls back to the first joined
 * workspace.
 */
export const resolveDefaultWorkspace = <Listed extends Pick<WorkspaceMetadataWithTimestamps, 'id' | 'role' | 'title'>>(
  workspaces: readonly Listed[],
): Listed | undefined => {
  const joined = joinedWorkspaces(workspaces)
  return joined.find(({ title }) => title.trim().toLowerCase() === DEFAULT_WORKSPACE_TITLE.toLowerCase()) ?? joined[0]
}

/**
 * Picks the workspace the app is focused on from the user's joined workspaces:
 * 1. The workspace named by the current route, if the user is in it.
 * 2. The workspace the user last selected, if they are still in it.
 * 3. The user's default "Personal" workspace, or else their most recently active joined workspace.
 */
export const resolveActiveWorkspace = <Listed extends Pick<WorkspaceMetadataWithTimestamps, 'id' | 'role' | 'title'>>(
  workspaces: readonly Listed[],
  preferredId: string | undefined,
  routeWorkspaceId?: string,
): Listed | undefined => {
  const joined = joinedWorkspaces(workspaces)
  if (routeWorkspaceId) {
    const fromRoute = joined.find(({ id }) => id === routeWorkspaceId)
    if (fromRoute) return fromRoute
  }
  if (preferredId) {
    const preferred = joined.find(({ id }) => id === preferredId)
    if (preferred) return preferred
  }
  return resolveDefaultWorkspace(joined)
}
