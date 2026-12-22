import { useSyncExternalStore } from 'react'
import {
  readSidebarAppsDock,
  readSidebarPromoteApps,
  readSidebarWorkspaceFolders,
  readStartGadgetsLayout,
  subscribeSidebarAppsDock,
  subscribeSidebarPromoteApps,
  subscribeSidebarWorkspaceFolders,
  subscribeStartGadgetsLayout,
  writeSidebarAppsDock,
  writeSidebarPromoteApps,
  writeSidebarWorkspaceFolders,
  writeStartGadgetsLayout,
  type StartGadgetsLayout,
} from '@/prefs/gadgetsIa'

/** The active Gadgets IA prototype choices on this device, kept current as they change. */
export const useGadgetsIa = (): {
  startLayout: StartGadgetsLayout
  setStartLayout: (next: StartGadgetsLayout) => void
  sidebarAppsDock: boolean
  setSidebarAppsDock: (next: boolean) => void
  sidebarPromoteApps: boolean
  setSidebarPromoteApps: (next: boolean) => void
  sidebarWorkspaceFolders: boolean
  setSidebarWorkspaceFolders: (next: boolean) => void
} => {
  const startLayout = useSyncExternalStore(subscribeStartGadgetsLayout, readStartGadgetsLayout)
  const sidebarAppsDock = useSyncExternalStore(subscribeSidebarAppsDock, readSidebarAppsDock)
  const sidebarPromoteApps = useSyncExternalStore(subscribeSidebarPromoteApps, readSidebarPromoteApps)
  const sidebarWorkspaceFolders = useSyncExternalStore(subscribeSidebarWorkspaceFolders, readSidebarWorkspaceFolders)
  return {
    startLayout,
    setStartLayout: writeStartGadgetsLayout,
    sidebarAppsDock,
    setSidebarAppsDock: writeSidebarAppsDock,
    sidebarPromoteApps,
    setSidebarPromoteApps: writeSidebarPromoteApps,
    sidebarWorkspaceFolders,
    setSidebarWorkspaceFolders: writeSidebarWorkspaceFolders,
  }
}
