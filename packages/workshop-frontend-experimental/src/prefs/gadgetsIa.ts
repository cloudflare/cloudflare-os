import { flag, watched } from './watched'

/**
 * What the bare start page (`/`) shows below the composer:
 * - `default`: the stock mixed `StartShortcuts` grid
 * - `tabs`: segmented tabs (`Apps` | `Workspaces` | `All`) above the shortcut grid
 * - `launcher`: two-shelf OS launcher (`Your Apps` + `Recent Workspaces`)
 */
export type StartGadgetsLayout = 'default' | 'tabs' | 'launcher'

const parseStartLayout = (value: unknown): StartGadgetsLayout | undefined =>
  value === 'default' || value === 'tabs' || value === 'launcher' ? value : undefined

const startLayoutStore = watched('workshop-app:proto:start-gadgets-layout', parseStartLayout, 'launcher')
const sidebarDockStore = watched('workshop-app:proto:sidebar-apps-dock', flag, false)
const sidebarPromoteStore = watched('workshop-app:proto:sidebar-promote-apps', flag, false)
const sidebarFoldersStore = watched('workshop-app:proto:sidebar-workspace-folders', flag, true)

export const readStartGadgetsLayout = startLayoutStore.read
export const writeStartGadgetsLayout = startLayoutStore.write
export const subscribeStartGadgetsLayout = startLayoutStore.subscribe

export const readSidebarAppsDock = sidebarDockStore.read
export const writeSidebarAppsDock = sidebarDockStore.write
export const subscribeSidebarAppsDock = sidebarDockStore.subscribe

export const readSidebarPromoteApps = sidebarPromoteStore.read
export const writeSidebarPromoteApps = sidebarPromoteStore.write
export const subscribeSidebarPromoteApps = sidebarPromoteStore.subscribe

export const readSidebarWorkspaceFolders = sidebarFoldersStore.read
export const writeSidebarWorkspaceFolders = sidebarFoldersStore.write
export const subscribeSidebarWorkspaceFolders = sidebarFoldersStore.subscribe
