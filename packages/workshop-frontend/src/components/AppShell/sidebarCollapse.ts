import { createContext, useContext, useEffect } from 'react'

/**
 * Whether the shell's sidebar is collapsed, and the toggle that ⌘B also drives. Provided by
 * AppShell so a page's own title bar can carry a sidebar toggle.
 */
export type SidebarCollapse = {
  collapsed: boolean
  onToggle: () => void
  /**
   * Says a page's title bar shows the toggle, until the returned function is called. While one
   * does, the sidebar leaves the toggle to it and hides fully when collapsed, as a harness's does;
   * other pages keep the sidebar's own toggle and its collapsed rail.
   */
  registerPageToggle: () => () => void
}

export const SidebarCollapseContext = createContext<SidebarCollapse>({
  collapsed: false,
  onToggle: () => {},
  registerPageToggle: () => () => {},
})

export const useSidebarCollapse = () => useContext(SidebarCollapseContext)

/** For a title bar that shows the sidebar toggle: registers it while mounted. */
export const usePageSidebarToggle = (): Pick<SidebarCollapse, 'collapsed' | 'onToggle'> => {
  const { collapsed, onToggle, registerPageToggle } = useSidebarCollapse()
  useEffect(() => registerPageToggle(), [registerPageToggle])
  return { collapsed, onToggle }
}
