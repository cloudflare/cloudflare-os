import { createContext, useContext } from 'react'

/**
 * Whether the shell's sidebar is collapsed to its icon rail, and the toggle that ⌘B also drives.
 * Provided by AppShell so a page's own title bar can carry a sidebar toggle.
 */
export type SidebarCollapse = {
  collapsed: boolean
  onToggle: () => void
}

export const SidebarCollapseContext = createContext<SidebarCollapse>({
  collapsed: false,
  onToggle: () => {},
})

export const useSidebarCollapse = () => useContext(SidebarCollapseContext)
