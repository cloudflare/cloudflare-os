import type { OutputRef } from './preferenceFields'

/** What names a workspace among everything pinned to the sidebar (`AppPreferences.pinOrder`). */
export const workspacePinKey = (workspaceId: string) => `workspace:${workspaceId}`

/** The workspace `key` names, if it names one. */
export const workspaceOfPinKey = (key: string) => (key.startsWith('workspace:') ? key.slice('workspace:'.length) : undefined)

/** What names an app, or anything else the library has, among everything pinned to the sidebar. */
export const appPinKey = ({ workspaceId, workpieceId }: OutputRef) => `app:${workspaceId}/${workpieceId}`

/** The app `key` names, if it names one. */
export const appOfPinKey = (key: string): OutputRef | undefined => {
  const found = /^app:(.+)\/(\d+)$/.exec(key)
  return found ? { workspaceId: found[1], workpieceId: Number(found[2]) } : undefined
}

/** Whether `key` names an app rather than a workspace. */
export const isAppPinKey = (key: string) => key.startsWith('app:')
