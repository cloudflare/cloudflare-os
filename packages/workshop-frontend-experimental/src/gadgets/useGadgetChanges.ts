import { setAppPinned } from '@/library/pinnedApps'
import { appPinKey } from '@/prefs/pinKeys'
import { usePreferences } from '@/prefs/UserPreferencesContext'
import { useApi } from '@/rpc/ApiContext'
import { leavePinOrder } from '@/workspaces/pinOrder'
import type { GadgetLook } from '@gadgets/workshop-shared/api'
import { deleteGadget, relookGadget, renameGadget } from './gadgetChanges'

/**
 * Renames a gadget, changes its icon and deletes it, for everyone with access to its workspace,
 * through the connection there is at the time. Deleting also clears any sidebar pin for it. Each rejects with why it
 * could not be done.
 */
export const useGadgetChanges = () => {
  const { api } = useApi()
  const preferences = usePreferences()
  const open = (workspaceId: string) => () => api.openWorkspace(workspaceId)
  return {
    rename: (gadget: { workspaceId: string; workpieceId: number }, title: string) => renameGadget(open(gadget.workspaceId), gadget.workpieceId, title),
    setLook: (gadget: { workspaceId: string; workpieceId: number }, look: GadgetLook) => relookGadget(open(gadget.workspaceId), gadget.workpieceId, look),
    remove: async (gadget: { workspaceId: string; workpieceId: number }) => {
      await deleteGadget(open(gadget.workspaceId), gadget.workpieceId)
      if (setAppPinned(preferences, { ...gadget, title: '' }, false)) leavePinOrder(preferences, appPinKey(gadget))
    },
  }
}
