import { useCallback, useEffect, useMemo, useState } from 'react'
import Sidebar from '../../features/sidebar/Sidebar'
import CommandPalette from './CommandPalette'
import { OPEN_COMMAND_PALETTE_EVENT } from './commandPaletteBus'
import { SidebarCollapseContext } from './sidebarCollapse'
import { SidebarDataProvider } from '../../features/sidebar/SidebarDataProvider'
import { WorkspaceActionsProvider } from '../../features/sidebar/WorkspaceActionsProvider'
import { UpdateAvailableNotice } from '../../features/deployment-updates/UpdateAvailableNotice'

const STORAGE_KEY_COLLAPSED = 'gadgets:sidebar-collapsed'

// Read synchronously for the initial state so the rail doesn't flash open then collapse.
const readCollapsed = (): boolean => {
  try {
    return localStorage.getItem(STORAGE_KEY_COLLAPSED) === '1'
  } catch {
    return false
  }
}

/**
 * The signed-in application chrome: the sidebar and the routed page beside it, with no top bar.
 * Every signed-in route renders inside it, the workspace page included, so a page owns its own
 * title bar. Connection loss and the admin notice are shown in the sidebar.
 */
const AppShell = ({ children }: { children: React.ReactNode }) => {
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [pageToggles, setPageToggles] = useState(0)
  const registerPageToggle = useCallback(() => {
    setPageToggles((count) => count + 1)
    return () => setPageToggles((count) => count - 1)
  }, [])

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev
      try { localStorage.setItem(STORAGE_KEY_COLLAPSED, next ? '1' : '0') } catch {}
      return next
    })
  }, [])

  // ⌘K / Ctrl+K opens the command palette and ⌘B / Ctrl+B toggles the sidebar, as in the
  // harnesses. The rail's search button opens the palette via a custom event.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // An editor that handled the key (CodeMirror's Ctrl+B / Ctrl+K on macOS) keeps it.
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      const key = e.key.toLowerCase()
      if (key === 'k') {
        e.preventDefault()
        setPaletteOpen((o) => !o)
      } else if (key === 'b') {
        e.preventDefault()
        toggleCollapsed()
      }
    }
    const onOpen = () => setPaletteOpen(true)
    document.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen)
    return () => {
      document.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen)
    }
  }, [toggleCollapsed])

  const sidebarCollapse = useMemo(
    () => ({ collapsed, onToggle: toggleCollapsed, registerPageToggle }),
    [collapsed, toggleCollapsed, registerPageToggle],
  )

  return (
    <SidebarCollapseContext.Provider value={sidebarCollapse}>
      <SidebarDataProvider>
        <div className="flex h-full min-h-0 w-full overflow-hidden bg-kumo-base">
          {/* Around the page too, which reads again who has access after the sidebar's share dialog. */}
          <WorkspaceActionsProvider>
            <Sidebar collapsed={collapsed} onToggleCollapsed={toggleCollapsed} pageOwnsToggle={pageToggles > 0} />
            <main className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">{children}</main>
          </WorkspaceActionsProvider>
          <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
          <UpdateAvailableNotice />
        </div>
      </SidebarDataProvider>
    </SidebarCollapseContext.Provider>
  )
}

export default AppShell
